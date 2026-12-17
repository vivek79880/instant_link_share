# In-memory chat rooms.
# Run ONE uvicorn worker. A second worker would have its own empty room list.

import json
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

NAME_LIMIT = 20
MESSAGE_LIMIT = 500
BASE_DIR = Path(__file__).resolve().parent


def valid_code(code: str) -> bool:
    return len(code) == 6 and code.isdigit()


def clean_name(raw: str) -> str:
    """Keep a short, printable name."""
    if not isinstance(raw, str):
        return ""
    kept = [ch for ch in raw if ch.isprintable()]
    return " ".join("".join(kept).split())[:NAME_LIMIT]


def clean_message(raw: str) -> str:
    """Keep a short, printable message. Blank text becomes an empty string."""
    if not isinstance(raw, str):
        return ""
    kept = [ch for ch in raw if ch == "\n" or ch.isprintable()]
    return "".join(kept).strip()[:MESSAGE_LIMIT]


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class ConnectionManager:
    """Tracks who is in each room and sends events to them."""

    def __init__(self) -> None:
        # code -> list of {"ws": WebSocket, "name": str}
        self.rooms: dict[str, list[dict]] = {}

    def create_room(self) -> str:
        for _ in range(30):
            code = f"{secrets.randbelow(1_000_000):06d}"
            if code not in self.rooms:
                self.rooms[code] = []
                return code
        raise RuntimeError("Could not make a room code")

    def room_exists(self, code: str) -> bool:
        return valid_code(code) and code in self.rooms

    async def connect(self, code: str, websocket: WebSocket, name: str) -> bool:
        if code not in self.rooms:
            await websocket.close(code=4004)
            return False
        await websocket.accept()
        # accept() waits, so the room may have closed in between.
        if code not in self.rooms:
            await websocket.close(code=4004)
            return False
        self.rooms[code].append({"ws": websocket, "name": name})
        return True

    def disconnect(self, code: str, websocket: WebSocket) -> Optional[str]:
        users = self.rooms.get(code)
        if users is None:
            return None
        name = None
        kept = []
        for user in users:
            if user["ws"] is websocket:
                name = user["name"]
            else:
                kept.append(user)
        if kept:
            self.rooms[code] = kept
        else:
            # Last person left, so the room is removed.
            del self.rooms[code]
        return name

    async def broadcast(
        self,
        code: str,
        payload: dict,
        sender: Optional[WebSocket] = None,
    ) -> None:
        for user in list(self.rooms.get(code, [])):
            outgoing = payload
            if sender is not None:
                outgoing = {**payload, "mine": user["ws"] is sender}
            try:
                await user["ws"].send_text(json.dumps(outgoing))
            except Exception:
                # That browser is already gone.
                self.disconnect(code, user["ws"])


manager = ConnectionManager()
app = FastAPI(docs_url=None, redoc_url=None)


@app.post("/api/rooms")
async def create_room():
    try:
        code = manager.create_room()
    except RuntimeError:
        return JSONResponse({"error": "Server is full. Try again."}, status_code=503)
    return JSONResponse({"code": code}, status_code=201)


@app.get("/api/rooms/{code}")
async def get_room(code: str):
    if manager.room_exists(code):
        return {"exists": True}
    return JSONResponse({"exists": False}, status_code=404)


def read_incoming(raw: str) -> Optional[str]:
    """Turn a client frame into message text. None means 'ignore'."""
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict) or data.get("type") == "ping":
        return None
    text = clean_message(data.get("text", ""))
    return text or None


@app.websocket("/ws/{code}")
async def chat_socket(websocket: WebSocket, code: str, name: str = ""):
    name = clean_name(name)
    if not manager.room_exists(code) or not name:
        await websocket.close(code=4004 if not manager.room_exists(code) else 4000)
        return

    if not await manager.connect(code, websocket, name):
        return

    await manager.broadcast(code, {
        "type": "system",
        "text": f"{name} joined",
        "time": now_iso(),
    })

    try:
        while True:
            text = read_incoming(await websocket.receive_text())
            if not text:
                continue
            await manager.broadcast(
                code,
                {
                    "type": "message",
                    "name": name,
                    "text": text,
                    "time": now_iso(),
                },
                sender=websocket,
            )
    except WebSocketDisconnect:
        left_name = manager.disconnect(code, websocket)
        if left_name and manager.room_exists(code):
            await manager.broadcast(code, {
                "type": "system",
                "text": f"{left_name} left",
                "time": now_iso(),
            })


# Pages and assets. This is last so /api and /ws are matched first.
app.mount("/", StaticFiles(directory=BASE_DIR / "static", html=True), name="static")
