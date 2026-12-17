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
# A 10MB photo becomes about 14MB once it is encrypted. Refuse anything bigger.
MAX_SECRET = 15 * 1024 * 1024
BASE_DIR = Path(__file__).resolve().parent


def valid_code(code: str) -> bool:
    return len(code) == 6 and code.isdigit()


def clean_name(raw: str) -> str:
    """Keep a short, printable name."""
    if not isinstance(raw, str):
        return ""
    kept = [ch for ch in raw if ch.isprintable()]
    return " ".join("".join(kept).split())[:NAME_LIMIT]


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
        self.rooms[code].append({"ws": websocket, "name": name, "leave": False})
        return True

    def mark_leave(self, code: str, websocket: WebSocket) -> None:
        for user in self.rooms.get(code, []):
            if user["ws"] is websocket:
                user["leave"] = True
                return

    def disconnect(self, code: str, websocket: WebSocket) -> Optional[dict]:
        users = self.rooms.get(code)
        if users is None:
            return None
        gone = None
        kept = []
        for user in users:
            if user["ws"] is websocket:
                gone = user
            else:
                kept.append(user)
        if kept:
            self.rooms[code] = kept
        else:
            # Last person left, so the room is removed.
            del self.rooms[code]
        if gone is None:
            return None
        return {"name": gone["name"], "leave": bool(gone.get("leave"))}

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


def read_frame(raw: str) -> Optional[dict]:
    """Read one client event. Chat text stays encrypted, so it is not opened here."""
    if not isinstance(raw, str) or len(raw) > MAX_SECRET + 2048:
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    kind = data.get("type")
    if kind in ("ping", None):
        return None
    if kind in ("leave", "clear"):
        return {"type": kind}
    if kind == "secret":
        body = data.get("body")
        if isinstance(body, str) and 0 < len(body) <= MAX_SECRET:
            return {"type": "secret", "body": body}
    return None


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
            frame = read_frame(await websocket.receive_text())
            if not frame:
                continue
            if frame["type"] == "leave":
                # A real Leave click. Refresh does not send this.
                manager.mark_leave(code, websocket)
                continue
            if frame["type"] == "clear":
                await manager.broadcast(code, {"type": "clear"})
                continue
            await manager.broadcast(
                code,
                {"type": "secret", "body": frame["body"]},
                sender=websocket,
            )
    except WebSocketDisconnect:
        left = manager.disconnect(code, websocket)
        if not left or not manager.room_exists(code):
            return
        notice = {
            "type": "system",
            "text": f"{left['name']} left",
            "time": now_iso(),
        }
        if not left["leave"]:
            # A refresh drops the socket. One event clears the old chat, then says they left.
            notice["clear"] = True
        await manager.broadcast(code, notice)


# The warning picture, then the page. Root is last so /api and /ws win.
app.mount("/images", StaticFiles(directory=BASE_DIR / "images"), name="images")
app.mount("/", StaticFiles(directory=BASE_DIR / "static", html=True), name="static")
