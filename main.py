# In-memory chat rooms.
# Run ONE uvicorn worker. A second worker would have its own empty room list.

import asyncio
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
# A 10MB photo becomes about 14MB once it is encrypted. Refuse anything bigger.
MAX_SECRET = 15 * 1024 * 1024
ROOM_SECONDS = 60 * 60
WARN_SECONDS = 5 * 60
BOOM_SECONDS = 10
# Photos stay inside an encrypted "secret" frame. These four are the flying reactions.
REACTIONS = {"😂", "❤️", "🔥", "👏"}
BASE_DIR = Path(__file__).resolve().parent

# Harmless jokes. {name} is swapped for someone who is in the room.
ROASTS = [
    "{name} still waits for the dial-up noise to finish.",
    "{name} would lose a staring contest with a loading bar.",
    "{name} brings a pencil to a group chat.",
    "{name} says brb and comes back next season.",
    "{name} has a folder called final_final_really_final.",
    "{name} reads the terms and conditions. Nobody asked for this.",
    "{name} claps when the plane lands. In a chat room.",
    "{name} saves every meme and can find none of them.",
    "{name} types lol and then explains the joke.",
    "{name} would pause a game to read a tooltip.",
    "{name} has 40 browser tabs and all of them are lost.",
    "{name} says one sec and means one geological era.",
    "{name} replies to the first email with 'per my last email'.",
    "{name} still has a ringtone from 2007 and it slaps.",
    "{name} would ask a magic 8 ball for a second opinion.",
    "{name} names the wifi and then forgets the password.",
    "{name} laughs at their own message and honestly it helps.",
    "{name} brings a spreadsheet to a picnic.",
    "{name} says 'quick question' and opens a trilogy.",
    "{name} still checks if the floppy is in the drive.",
    "{name} would negotiate with a captcha.",
    "{name} has a to-do list for making a to-do list.",
    "{name} whispers in real life too, for no reason.",
    "{name} treats a tiny update like a season finale.",
    "{name} would get lost in a one-room house with a map.",
    "{name} says 'I'll be offline' and stays extremely online.",
    "{name} alphabetizes their snacks.",
    "{name} hits reply all and then starts the apology tour.",
    "{name} still blows on the cartridge.",
    "{name} would put a spoiler tag on the weather.",
]

HELP = "\n".join([
    "/roll — dice, 1 to 6",
    "/flip — Heads or Tails",
    "/spin — pick someone in the room",
    "/roast <name> — a silly roast",
    "/whisper <name> <message> — only the two of you see it",
    "/pirate <text> — pirate talk",
    "/uwu <text> — uwu talk",
    "/shout <text> — BIG LETTERS",
    "/shake — shake every screen for 2 seconds",
    "/party — confetti",
    "/help — this list",
])


def valid_code(code: str) -> bool:
    return len(code) == 6 and code.isdigit()


def clean_name(raw: str) -> str:
    """Keep a short, printable name."""
    if not isinstance(raw, str):
        return ""
    kept = [ch for ch in raw if ch.isprintable()]
    return " ".join("".join(kept).split())[:NAME_LIMIT]


def clip_text(text: str) -> str:
    return text[:MESSAGE_LIMIT]


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def pirate_talk(text: str) -> str:
    table = {
        "hello": "ahoy",
        "hi": "ahoy",
        "friend": "matey",
        "yes": "aye",
        "my": "me",
        "you": "ye",
        "your": "yer",
        "is": "be",
        "are": "be",
    }
    words = [table.get(word.lower(), word) for word in text.split()]
    return clip_text("Arrr! " + " ".join(words) + " Ye scallywag!")


def uwu_talk(text: str) -> str:
    out = text.replace("r", "w").replace("l", "w").replace("R", "W").replace("L", "W")
    return clip_text(out + " uwu")


def shout_talk(text: str) -> str:
    return clip_text(text.upper())


class ConnectionManager:
    """Tracks who is in each room and sends events to them."""

    def __init__(self) -> None:
        # code -> list of {"ws", "name", "leave"}
        self.rooms: dict[str, list] = {}
        # code -> id for this life of the room, so an old timer cannot close a new one
        self.tokens: dict[str, str] = {}

    def create_room(self) -> tuple:
        for _ in range(30):
            code = f"{secrets.randbelow(1_000_000):06d}"
            if code not in self.rooms:
                token = secrets.token_hex(8)
                self.rooms[code] = []
                self.tokens[code] = token
                return code, token
        raise RuntimeError("Could not make a room code")

    def room_exists(self, code: str) -> bool:
        return valid_code(code) and code in self.rooms

    def names(self, code: str) -> list:
        return [user["name"] for user in self.rooms.get(code, [])]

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
            # Last person left, so the room and its timer are dropped.
            self.rooms.pop(code, None)
            self.tokens.pop(code, None)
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

    async def send_one(self, websocket: WebSocket, payload: dict) -> None:
        try:
            await websocket.send_text(json.dumps(payload))
        except Exception:
            return

    async def vanish(self, code: str, token: Optional[str], msg_id: str) -> None:
        """Remove one self-destruct message after 10 seconds."""
        await asyncio.sleep(BOOM_SECONDS)
        if not token or self.tokens.get(code) != token:
            return
        await self.broadcast(code, {"type": "delete", "id": msg_id})

    async def watch_room(self, code: str, token: str) -> None:
        """Warn at 5 minutes left, then close the room at 1 hour."""
        await asyncio.sleep(max(0, ROOM_SECONDS - WARN_SECONDS))
        if self.tokens.get(code) != token:
            return
        await self.broadcast(code, {
            "type": "system",
            "text": "This room will explode in 5 minutes 💣",
            "time": now_iso(),
        })
        await asyncio.sleep(max(0, WARN_SECONDS))
        if self.tokens.get(code) != token:
            return
        await self.broadcast(code, {
            "type": "system",
            "text": "Time's up. This room exploded 💥",
            "time": now_iso(),
        })
        await self.close_room(code, token)

    async def close_room(self, code: str, token: str) -> None:
        if self.tokens.get(code) != token:
            return
        self.tokens.pop(code, None)
        users = self.rooms.pop(code, [])
        for user in users:
            try:
                await user["ws"].close(code=1000)
            except Exception:
                pass


manager = ConnectionManager()
app = FastAPI(docs_url=None, redoc_url=None)


def find_name(code: str, raw: str) -> str:
    """Match a whole name, ignoring case. Names may contain spaces."""
    wanted = " ".join(raw.split()).casefold()
    if not wanted:
        return ""
    for name in manager.names(code):
        if name.casefold() == wanted:
            return name
    return ""


def split_whisper(code: str, rest: str) -> tuple:
    """Longest current name first, then the rest is the secret text."""
    rest = rest.strip()
    folded = rest.casefold()
    names = sorted(manager.names(code), key=len, reverse=True)
    for name in names:
        key = name.casefold()
        if folded == key or folded.startswith(key + " "):
            return name, rest[len(name):].strip()
    return "", ""


def with_boom(payload: dict, boom: bool) -> dict:
    if boom:
        payload["id"] = secrets.token_hex(4)
        payload["boom"] = True
    return payload


def schedule_delete(code: str, payload: dict) -> None:
    if payload.get("boom"):
        asyncio.create_task(manager.vanish(code, manager.tokens.get(code), payload["id"]))


async def say_system(code: str, text: str, boom: bool) -> None:
    payload = with_boom({
        "type": "system",
        "text": clip_text(text),
        "time": now_iso(),
    }, boom)
    await manager.broadcast(code, payload)
    schedule_delete(code, payload)


async def say_message(code: str, websocket: WebSocket, name: str, text: str, boom: bool) -> None:
    payload = with_boom({
        "type": "message",
        "name": name,
        "text": clip_text(text),
        "time": now_iso(),
    }, boom)
    await manager.broadcast(code, payload, sender=websocket)
    schedule_delete(code, payload)


async def say_private(code: str, websocket: WebSocket, text: str, boom: bool) -> None:
    payload = with_boom({"type": "private", "text": text}, boom)
    await manager.send_one(websocket, payload)
    schedule_delete(code, payload)


async def say_whisper(
    code: str,
    websocket: WebSocket,
    name: str,
    target: str,
    text: str,
    boom: bool,
) -> None:
    payload = with_boom({
        "type": "whisper",
        "name": name,
        "text": clip_text(text),
        "time": now_iso(),
    }, boom)
    allowed = {name, target}
    for user in list(manager.rooms.get(code, [])):
        if user["name"] not in allowed:
            continue
        outgoing = {**payload, "mine": user["ws"] is websocket}
        try:
            await user["ws"].send_text(json.dumps(outgoing))
        except Exception:
            manager.disconnect(code, user["ws"])
    schedule_delete(code, payload)


async def run_command(code: str, websocket: WebSocket, name: str, text: str, boom: bool) -> None:
    parts = text.split(maxsplit=1)
    cmd = parts[0].lower()
    rest = parts[1].strip() if len(parts) > 1 else ""

    if cmd == "/roll":
        rolled = secrets.randbelow(6) + 1
        await say_system(code, f"{name} rolled a {rolled} 🎲", boom)
        return
    if cmd == "/flip":
        await say_system(code, secrets.choice(("Heads", "Tails")), boom)
        return
    if cmd == "/spin":
        people = manager.names(code)
        if people:
            picked = secrets.choice(people)
            await say_system(code, f"The wheel picked {picked} 🎯", boom)
        return
    if cmd == "/roast":
        target = find_name(code, rest)
        if not target:
            await say_private(code, websocket, "Nobody in this room has that name.", boom)
            return
        line = secrets.choice(ROASTS).replace("{name}", target)
        await say_system(code, line, boom)
        return
    if cmd == "/whisper":
        target, message = split_whisper(code, rest)
        if not target:
            await say_private(code, websocket, "Nobody in this room has that name.", boom)
            return
        if not message:
            await say_private(code, websocket, "Add a whisper.", boom)
            return
        await say_whisper(code, websocket, name, target, message, boom)
        return
    if cmd in ("/pirate", "/uwu", "/shout"):
        if not rest:
            await say_private(code, websocket, "Add some text.", boom)
            return
        changed = {"/pirate": pirate_talk, "/uwu": uwu_talk, "/shout": shout_talk}[cmd](rest)
        await say_message(code, websocket, name, changed, boom)
        return
    if cmd == "/shake":
        await manager.broadcast(code, {"type": "shake"})
        await say_system(code, f"{name} shook the room", boom)
        return
    if cmd == "/party":
        await manager.broadcast(code, {"type": "party"})
        return
    if cmd == "/help":
        await say_private(code, websocket, HELP, boom)
        return
    await say_private(code, websocket, "Unknown command", boom)


@app.post("/api/rooms")
async def create_room():
    try:
        code, token = manager.create_room()
    except RuntimeError:
        return JSONResponse({"error": "Server is full. Try again."}, status_code=503)
    # One task per room. It shares this process's room list.
    asyncio.create_task(manager.watch_room(code, token))
    return JSONResponse({"code": code}, status_code=201)


@app.get("/api/rooms/{code}")
async def get_room(code: str):
    if manager.room_exists(code):
        return {"exists": True}
    return JSONResponse({"exists": False}, status_code=404)


def read_frame(raw: str) -> Optional[dict]:
    """Accept secret, command, reaction, leave, and clear. Drop anything else."""
    if not isinstance(raw, str) or len(raw) > MAX_SECRET + 2048:
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    kind = data.get("type")
    # secret = locked message, emoji, or photo. sticker is that same photo path.
    if kind in ("ping", None):
        return None
    if kind in ("leave", "clear"):
        return {"type": kind}
    if kind == "secret":
        body = data.get("body")
        if isinstance(body, str) and 0 < len(body) <= MAX_SECRET:
            frame = {"type": "secret", "body": body}
            if data.get("boom") is True:
                frame["boom"] = True
            return frame
        return None
    if kind == "command":
        text = data.get("text")
        if isinstance(text, str):
            text = text.strip()
            if text.startswith("/") and len(text) <= MESSAGE_LIMIT:
                frame = {"type": "command", "text": text}
                if data.get("boom") is True:
                    frame["boom"] = True
                return frame
        return None
    if kind == "reaction":
        emoji = data.get("emoji")
        if emoji in REACTIONS:
            return {"type": "reaction", "emoji": emoji}
        return None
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
            if frame["type"] == "reaction":
                await manager.broadcast(code, {"type": "reaction", "emoji": frame["emoji"]})
                continue
            if frame["type"] == "command":
                await run_command(
                    code,
                    websocket,
                    name,
                    frame["text"],
                    bool(frame.get("boom")),
                )
                continue
            # Locked chat, emoji, or photo. The server does not open it.
            secret = {"type": "secret", "body": frame["body"]}
            if frame.get("boom"):
                secret["id"] = secrets.token_hex(4)
                secret["boom"] = True
            await manager.broadcast(code, secret, sender=websocket)
            schedule_delete(code, secret)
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
