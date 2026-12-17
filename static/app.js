// Chat room page.
// Message text is added with text nodes and textContent, never innerHTML.

const homeView = document.querySelector("#home");
const createView = document.querySelector("#create");
const joinView = document.querySelector("#join");
const chatView = document.querySelector("#chat");

const homeError = document.querySelector("#home-error");
const createCode = document.querySelector("#create-code");
const createForm = document.querySelector("#create-form");
const createName = document.querySelector("#create-name");
const createError = document.querySelector("#create-error");
const joinForm = document.querySelector("#join-form");
const joinCode = document.querySelector("#join-code");
const joinName = document.querySelector("#join-name");
const joinError = document.querySelector("#join-error");
const messagesEl = document.querySelector("#messages");
const chatCode = document.querySelector("#chat-code");
const sendForm = document.querySelector("#send-form");
const messageInput = document.querySelector("#message-input");

let socket = null;
let pingTimer = null;
let roomCode = "";
let inRoom = false;
let leaving = false;

function show(view) {
  for (const section of [homeView, createView, joinView, chatView]) {
    section.hidden = section !== view;
  }
}

function setError(node, text) {
  node.textContent = text;
  node.hidden = !text;
}

function clip(value, max) {
  return Array.from(value).slice(0, max).join("");
}

function clipName(value) {
  return clip(value.trim().replace(/\s+/g, " "), 20);
}

function stopPing() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function closeSocket() {
  const old = socket;
  socket = null;
  stopPing();
  if (!old) return;
  old.onclose = null;
  old.close();
}

async function copyCode(code, button) {
  const previous = button.textContent;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(code);
    } else {
      const field = document.createElement("textarea");
      field.value = code;
      field.setAttribute("readonly", "");
      field.style.position = "fixed";
      field.style.left = "-9999px";
      document.body.appendChild(field);
      field.select();
      document.execCommand("copy");
      field.remove();
    }
    button.textContent = "Copied";
  } catch (err) {
    button.textContent = "Copy failed";
  }
  setTimeout(() => {
    button.textContent = previous;
  }, 1500);
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch (err) {
    return null;
  }
  return null;
}

function appendTextWithLinks(parent, text) {
  // Split on http(s) links. Everything else stays a text node.
  const pattern = /https?:\/\/[^\s]+/gi;
  let cursor = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) {
      parent.appendChild(document.createTextNode(text.slice(cursor, match.index)));
    }
    const rawUrl = match[0].replace(/[.,!?;:)\]}>]+$/g, "");
    const leftover = match[0].slice(rawUrl.length);
    const safe = safeHttpUrl(rawUrl);
    if (safe) {
      const link = document.createElement("a");
      link.href = safe;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = rawUrl;
      parent.appendChild(link);
    } else {
      parent.appendChild(document.createTextNode(rawUrl));
    }
    if (leftover) parent.appendChild(document.createTextNode(leftover));
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    parent.appendChild(document.createTextNode(text.slice(cursor)));
  }
}

function scrollDown() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function clearMessages() {
  while (messagesEl.firstChild) messagesEl.removeChild(messagesEl.firstChild);
}

function addNotice(text) {
  const line = document.createElement("p");
  line.className = "notice";
  line.textContent = text;
  messagesEl.appendChild(line);
  scrollDown();
}

function addMessage({ name, text, time, mine }) {
  const row = document.createElement("article");
  row.className = mine ? "msg mine" : "msg";

  const meta = document.createElement("div");
  meta.className = "meta";

  const who = document.createElement("span");
  who.textContent = name;

  const when = document.createElement("time");
  when.dateTime = time;
  when.textContent = formatTime(time);

  meta.append(who, when);

  const bubble = document.createElement("p");
  bubble.className = "bubble";
  appendTextWithLinks(bubble, text);

  row.append(meta, bubble);
  messagesEl.appendChild(row);
  scrollDown();
}

function renderPayload(payload) {
  if (!payload || typeof payload !== "object") return;
  if (payload.type === "system" && typeof payload.text === "string") {
    addNotice(payload.text);
    return;
  }
  if (payload.type === "message" && typeof payload.text === "string") {
    addMessage({
      name: typeof payload.name === "string" ? payload.name : "Someone",
      text: payload.text,
      time: typeof payload.time === "string" ? payload.time : "",
      mine: payload.mine === true,
    });
  }
}

function setComposerEnabled(enabled) {
  messageInput.disabled = !enabled;
  sendForm.querySelector("button").disabled = !enabled;
}

function enterChat(code) {
  inRoom = true;
  roomCode = code;
  chatCode.textContent = code;
  document.title = "Room " + code;
  messageInput.value = "";
  setComposerEnabled(true);
  clearMessages();
  show(chatView);
  if (!window.matchMedia("(pointer: coarse)").matches) messageInput.focus();
}

function leaveToHome() {
  inRoom = false;
  leaving = false;
  roomCode = "";
  document.title = "Chat Room";
  messageInput.value = "";
  setComposerEnabled(true);
  clearMessages();
  show(homeView);
}

function connect(code, name, onFail) {
  closeSocket();
  leaving = false;
  inRoom = false;
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const url = protocol + "://" + location.host + "/ws/" + encodeURIComponent(code)
    + "?name=" + encodeURIComponent(name);
  const ws = new WebSocket(url);
  socket = ws;

  ws.onopen = () => {
    stopPing();
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 25000);
  };

  ws.onmessage = (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch (err) {
      return;
    }
    if (!inRoom) enterChat(code);
    renderPayload(payload);
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    stopPing();
    if (leaving) {
      leaveToHome();
      return;
    }
    if (!inRoom) {
      onFail("Could not join that room. Check the code and try again.");
      return;
    }
    setComposerEnabled(false);
    addNotice("Disconnected.");
  };
}

document.querySelector("#create-btn").addEventListener("click", async () => {
  const button = document.querySelector("#create-btn");
  button.disabled = true;
  setError(homeError, "");
  try {
    const response = await fetch("/api/rooms", { method: "POST" });
    if (!response.ok) throw new Error("create failed");
    const data = await response.json();
    if (!/^\d{6}$/.test(data.code)) throw new Error("bad code");
    roomCode = data.code;
    createCode.textContent = data.code;
    setError(createError, "");
    show(createView);
  } catch (err) {
    setError(homeError, "Could not create a room. Try again.");
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#join-btn").addEventListener("click", () => {
  setError(joinError, "");
  show(joinView);
  if (!window.matchMedia("(pointer: coarse)").matches) joinCode.focus();
});

document.querySelector("#create-back").addEventListener("click", () => show(homeView));
document.querySelector("#join-back").addEventListener("click", () => show(homeView));

document.querySelector("#create-copy").addEventListener("click", (event) => {
  if (/^\d{6}$/.test(roomCode)) copyCode(roomCode, event.currentTarget);
});

document.querySelector("#chat-copy").addEventListener("click", (event) => {
  if (/^\d{6}$/.test(roomCode)) copyCode(roomCode, event.currentTarget);
});

joinCode.addEventListener("input", () => {
  joinCode.value = joinCode.value.replace(/\D/g, "").slice(0, 6);
});

createForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const name = clipName(createName.value);
  if (!name) {
    setError(createError, "Enter your name.");
    return;
  }
  if (!/^\d{6}$/.test(roomCode)) {
    setError(createError, "This room is missing. Go back and create it again.");
    return;
  }
  setError(createError, "");
  connect(roomCode, name, (message) => setError(createError, message));
});

joinForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = joinCode.value.trim();
  const name = clipName(joinName.value);
  if (!/^\d{6}$/.test(code)) {
    setError(joinError, "Enter the 6-digit code.");
    return;
  }
  if (!name) {
    setError(joinError, "Enter your name.");
    return;
  }
  setError(joinError, "");
  const button = joinForm.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const response = await fetch("/api/rooms/" + encodeURIComponent(code));
    if (!response.ok) {
      setError(joinError, "No room with that code. Check the 6 digits and try again.");
      return;
    }
    connect(code, name, (message) => {
      show(joinView);
      setError(joinError, message);
    });
  } catch (err) {
    setError(joinError, "Could not reach the server. Try again.");
  } finally {
    button.disabled = false;
  }
});

sendForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = clip(messageInput.value.trim(), 500);
  if (!text || !socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ text: text }));
  messageInput.value = "";
});

document.querySelector("#leave-btn").addEventListener("click", () => {
  leaving = true;
  if (socket) socket.close();
  else leaveToHome();
});
