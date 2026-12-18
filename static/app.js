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
const boomBtn = document.querySelector("#boom-btn");

const photoInput = document.querySelector("#photo-input");
const uploadPrompt = document.querySelector("#upload-prompt");
const uploadPromptImage = document.querySelector("#upload-prompt-image");
const uploadPromptText = document.querySelector("#upload-prompt-text");

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const MAX_IMAGE = 10 * 1024 * 1024;
const PROMPT_IMAGE = "/images/Meme-circulated-on-WhatsApp-Personal-communication-Moscow-2020.webp";

let socket = null;
let pingTimer = null;
let roomCode = "";
let myName = "";
let roomKey = null;
let inRoom = false;
let leaving = false;
let renderChain = Promise.resolve();

function show(view) {
  for (const section of [homeView, createView, joinView, chatView]) {
    section.hidden = section !== view;
  }
  updateDesktop(view);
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
  messagesEl.querySelectorAll("img").forEach((img) => {
    if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  });
  while (messagesEl.firstChild) messagesEl.removeChild(messagesEl.firstChild);
}

function bytesToB64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function b64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveKey(code) {
  const material = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(code),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: textEncoder.encode("chat-room-v1"),
      iterations: 120000,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptBytes(plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, roomKey, plain)
  );
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv, 0);
  packed.set(cipher, iv.length);
  return bytesToB64(packed);
}

async function decryptBytes(value) {
  const packed = b64ToBytes(value);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: packed.slice(0, 12) },
    roomKey,
    packed.slice(12)
  );
  return new Uint8Array(plain);
}

function packMessage(kind, extra) {
  const nameBytes = textEncoder.encode(myName).slice(0, 80);
  const timeBytes = textEncoder.encode(new Date().toISOString()).slice(0, 40);
  const out = new Uint8Array(3 + nameBytes.length + timeBytes.length + extra.length);
  let index = 0;
  out[index] = kind;
  index += 1;
  out[index] = nameBytes.length;
  index += 1;
  out.set(nameBytes, index);
  index += nameBytes.length;
  out[index] = timeBytes.length;
  index += 1;
  out.set(timeBytes, index);
  index += timeBytes.length;
  out.set(extra, index);
  return out;
}

function unpackMessage(bytes) {
  if (bytes.length < 3) return null;
  const kind = bytes[0];
  const nameLength = bytes[1];
  let index = 2;
  if (index + nameLength + 1 > bytes.length) return null;
  const name = textDecoder.decode(bytes.subarray(index, index + nameLength));
  index += nameLength;
  const timeLength = bytes[index];
  index += 1;
  if (index + timeLength > bytes.length) return null;
  const time = textDecoder.decode(bytes.subarray(index, index + timeLength));
  index += timeLength;
  const extra = bytes.subarray(index);
  if (kind === 1) return { kind: "text", name: name, time: time, text: textDecoder.decode(extra) };
  if (kind === 3 && !extra.length) return { kind: "buzz", name };
  if (kind === 2 && extra.length >= 1) {
    const mimeLength = extra[0];
    if (1 + mimeLength > extra.length) return null;
    return {
      kind: "image",
      name: name,
      time: time,
      mime: textDecoder.decode(extra.subarray(1, 1 + mimeLength)),
      data: extra.subarray(1 + mimeLength),
    };
  }
  return null;
}

function ftypBrand(bytes) {
  if (bytes.length < 12) return "";
  const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  if (box !== "ftyp") return "";
  return String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
}

function imageMime(bytes, size) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  if (bytes.length >= 6 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const declared = bytes[2] + (bytes[3] << 8) + (bytes[4] << 16) + (bytes[5] * 0x1000000);
    if (declared === size) return "image/bmp";
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) return "image/tiff";
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return "image/x-icon";
  }
  const brand = ftypBrand(bytes);
  if (brand === "avif" || brand === "avis") return "image/avif";
  if (["heic", "heix", "hevc", "hevx", "heif", "mif1", "msf1"].indexOf(brand) !== -1) return "image/heic";
  const preview = String.fromCharCode.apply(null, bytes.subarray(0, Math.min(bytes.length, 256)))
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase();
  if (preview.startsWith("<svg") || (preview.startsWith("<?xml") && preview.indexOf("<svg") !== -1)) {
    return "image/svg+xml";
  }
  return "";
}

function showUploadPrompt(text) {
  uploadPromptImage.src = PROMPT_IMAGE;
  uploadPromptText.textContent = text;
  if (typeof uploadPrompt.showModal === "function" && !uploadPrompt.open) uploadPrompt.showModal();
}

let sendChain = Promise.resolve();

function boomOn() {
  return boomBtn.getAttribute("aria-pressed") === "true";
}

function setBoom(on) {
  boomBtn.setAttribute("aria-pressed", on ? "true" : "false");
  boomBtn.classList.toggle("on", on);
}

function sendSecret(plain, boom) {
  const ws = socket;
  sendChain = sendChain.then(async () => {
    if (!ws || socket !== ws || ws.readyState !== WebSocket.OPEN || !roomKey) return;
    const body = await encryptBytes(plain);
    if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
    const payload = { type: "secret", body };
    if (boom) payload.boom = true;
    ws.send(JSON.stringify(payload));
  }).catch(() => {});
  return sendChain;
}

function dropNode(node) {
  node.querySelectorAll("img").forEach((img) => {
    if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  });
  node.remove();
}

function removeById(id) {
  if (typeof id !== "string") return;
  for (const node of messagesEl.querySelectorAll("[data-id]")) {
    if (node.dataset.id === id) dropNode(node);
  }
}

function markBoom(node, payload) {
  if (!node || !payload || payload.boom !== true || typeof payload.id !== "string") return;
  node.dataset.id = payload.id;
  const left = document.createElement("small");
  left.className = "countdown";
  left.textContent = "10s";
  const meta = node.querySelector(".meta");
  (meta || node).append(left);
  let n = 10;
  const timer = setInterval(() => {
    n -= 1;
    if (!node.isConnected || n <= 0) {
      clearInterval(timer);
      if (node.isConnected) dropNode(node);
      return;
    }
    left.textContent = n + "s";
  }, 1000);
}

function floatEmoji(emoji) {
  if (typeof emoji !== "string" || !emoji || emoji.length > 8) return;
  const node = document.createElement("span");
  node.className = "floater";
  node.textContent = emoji;
  node.style.left = (8 + Math.random() * 80) + "%";
  chatView.appendChild(node);
  node.addEventListener("animationend", () => node.remove());
  setTimeout(() => node.remove(), 1800);
}

function shakeRoom() {
  const desk = document.querySelector("#desktop");
  desk.classList.remove("shake-room");
  void desk.offsetWidth;
  desk.classList.add("shake-room");
  setTimeout(() => desk.classList.remove("shake-room"), 2000);
}

function party() {
  if (typeof window.confetti === "function") {
    window.confetti({ particleCount: 140, spread: 80, origin: { y: 0.65 } });
    return;
  }
  for (let i = 0; i < 14; i += 1) floatEmoji("🎉");
}

function addNotice(text, buzz = false) {
  const line = document.createElement("p");
  line.className = buzz ? "notice buzz" : "notice";
  line.textContent = text;
  messagesEl.appendChild(line);
  scrollDown();
  return line;
}

function addMessage({ name, text, time, mine, image, whisper, id, boom }) {
  const row = document.createElement("article");
  row.className = mine ? "msg mine" : "msg";
  if (whisper) row.classList.add("whisper");

  const meta = document.createElement("div");
  meta.className = "meta";

  const who = document.createElement("span");
  who.textContent = name;

  const when = document.createElement("time");
  when.dateTime = time;
  when.textContent = formatTime(time);

  meta.append(who, when);
  if (whisper) {
    const tag = document.createElement("span");
    tag.className = "whisper-tag";
    tag.textContent = "whisper";
    meta.append(tag);
  }

  const bubble = document.createElement("p");
  bubble.className = "bubble";
  if (image) {
    const img = document.createElement("img");
    img.onload = scrollDown;
    img.src = URL.createObjectURL(image);
    img.alt = "Photo";
    bubble.appendChild(img);
  } else {
    appendTextWithLinks(bubble, text);
  }

  row.append(meta, bubble);
  messagesEl.appendChild(row);
  markBoom(row, { id: id, boom: boom });
  scrollDown();
}

async function renderPayload(payload, ws) {
  if (!payload || typeof payload !== "object") return;
  if (payload.type === "clear" || payload.clear === true) {
    resetPicker();
    clearMessages();
    if (payload.type === "clear") return;
  }
  if (payload.type === "delete") {
    removeById(payload.id);
    return;
  }
  if (payload.type === "reaction") {
    floatEmoji(payload.emoji);
    return;
  }
  if (payload.type === "shake") {
    shakeRoom();
    return;
  }
  if (payload.type === "party") {
    party();
    return;
  }
  if (payload.type === "private" && typeof payload.text === "string") {
    const line = addNotice(payload.text);
    line.classList.add("private");
    markBoom(line, payload);
    return;
  }
  if ((payload.type === "whisper" || payload.type === "message") && typeof payload.text === "string") {
    addMessage({
      name: clip(payload.name || "Someone", 20),
      text: clip(payload.text, 500),
      time: typeof payload.time === "string" ? payload.time : "",
      mine: payload.mine === true,
      whisper: payload.type === "whisper",
      id: payload.id,
      boom: payload.boom === true,
    });
    return;
  }
  if (payload.type === "system" && typeof payload.text === "string") {
    const line = addNotice(payload.text);
    markBoom(line, payload);
    return;
  }
  if (payload.type !== "secret" || typeof payload.body !== "string") return;
  let opened;
  try {
    opened = unpackMessage(await decryptBytes(payload.body));
  } catch (err) {
    return;
  }
  if (!opened || socket !== ws) return;
  const name = clip(opened.name || "Someone", 20);
  const time = typeof opened.time === "string" ? opened.time : "";
  if (!payload.mine) notifyMessage(opened.kind);
  if (opened.kind === "buzz") {
    const line = addNotice(`${name}: BUZZ!`, true);
    markBoom(line, payload);
    playBuzz();
    return;
  }
  if (opened.kind === "text") {
    const text = clip((opened.text || "").trim(), 500);
    if (!text) return;
    addMessage({
      name: name,
      text: text,
      time: time,
      mine: payload.mine === true,
      id: payload.id,
      boom: payload.boom === true,
    });
    return;
  }
  if (opened.kind === "image" && opened.mime.indexOf("image/") === 0 && opened.data.length <= MAX_IMAGE) {
    addMessage({
      name: name,
      time: time,
      mine: payload.mine === true,
      image: new Blob([opened.data], { type: opened.mime }),
      id: payload.id,
      boom: payload.boom === true,
    });
  }
}

function setComposerEnabled(enabled) {
  messageInput.disabled = !enabled;
  photoInput.disabled = !enabled;
  for (const button of sendForm.querySelectorAll("button")) button.disabled = !enabled;
  if (!enabled) {
    closePicker();
    document.querySelector("#presence").textContent = "Offline";
    document.querySelector("#presence").classList.add("offline");
    document.querySelector("#buzz-menu").disabled = true;
  }
}

function enterChat(code) {
  inRoom = true;
  roomCode = code;
  chatCode.textContent = code;
  document.title = "Room " + code;
  messageInput.value = "";
  setBoom(false);
  setComposerEnabled(true);
  clearMessages();
  show(chatView);
  if (!window.matchMedia("(pointer: coarse)").matches) messageInput.focus();
}

function leaveToHome() {
  inRoom = false;
  leaving = false;
  roomCode = "";
  myName = "";
  roomKey = null;
  document.title = "Buzz! Messenger";
  messageInput.value = "";
  setComposerEnabled(true);
  clearMessages();
  show(homeView);
}

async function connect(code, name, onFail) {
  closeSocket();
  leaving = false;
  inRoom = false;
  myName = name;
  try {
    roomKey = await deriveKey(code);
  } catch (err) {
    roomKey = null;
    onFail("This page needs a secure connection before the chat can lock.");
    return;
  }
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
    renderChain = renderChain.then(async () => {
      if (socket !== ws) return;
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch (err) {
        return;
      }
      if (!inRoom) enterChat(code);
      await renderPayload(payload, ws);
    }).catch(() => {});
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    stopPing();
    // Finish painting the last line (the room-exploded note) before closing the composer.
    renderChain = renderChain.then(() => {
      if (socket !== ws) return;
      socket = null;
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
    }).catch(() => {});
  };
}

document.querySelector("#create-btn").addEventListener("click", async () => {
  const button = document.querySelector("#create-btn");
  button.disabled = true;
  setError(homeError, "");
  try {
    document.querySelector("#join-btn").disabled = true;
    const response = await fetch("/api/rooms", { method: "POST" });
    if (!response.ok) throw new Error("create failed");
    const data = await response.json();
    if (!/^\d{6}$/.test(data.code)) throw new Error("bad code");
    roomCode = data.code;
    createCode.textContent = data.code;
    setError(createError, "");
    show(createView);
    if (!window.matchMedia("(pointer: coarse)").matches) createName.focus();
  } catch (err) {
    setError(homeError, "Could not create a room. Try again.");
  } finally {
    document.querySelector("#join-btn").disabled = false;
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
  if (document.activeElement === document.querySelector("#emoji-search")) return;
  const text = clip(messageInput.value.trim(), 500);
  if (!text || !socket || socket.readyState !== WebSocket.OPEN) return;
  closePicker();
  messageInput.value = "";
  // A slash line is plain text so the server can run it. Everything else stays locked.
  if (text.startsWith("/")) {
    const payload = { type: "command", text: text };
    if (boomOn()) payload.boom = true;
    socket.send(JSON.stringify(payload));
    return;
  }
  sendSecret(packMessage(1, textEncoder.encode(text)), boomOn());
});

document.querySelector(".reactions").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || !socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "reaction", emoji: button.getAttribute("data-emoji") }));
});

boomBtn.addEventListener("click", () => {
  setBoom(!boomOn());
});

photoInput.addEventListener("change", async () => {
  const ws = socket;
  const file = photoInput.files && photoInput.files[0];
  photoInput.value = "";
  if (!file || !socket || socket.readyState !== WebSocket.OPEN) return;
  const head = new Uint8Array(await file.slice(0, 256).arrayBuffer());
  if (ws !== socket) return;
  const mime = imageMime(head, file.size);
  if (!mime) {
    showUploadPrompt("image upload kar jhaatu");
    return;
  }
  if (file.size > MAX_IMAGE) {
    showUploadPrompt("chal be jhaatu, 10mb se kam ki photo upload");
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (ws !== socket) return;
  const confirmed = imageMime(bytes.subarray(0, 256), file.size) || mime;
  const mimeBytes = textEncoder.encode(confirmed);
  const extra = new Uint8Array(1 + mimeBytes.length + bytes.length);
  extra[0] = mimeBytes.length;
  extra.set(mimeBytes, 1);
  extra.set(bytes, 1 + mimeBytes.length);
  await sendSecret(packMessage(2, extra), boomOn());
});

document.querySelector("#upload-prompt-ok").addEventListener("click", () => {
  uploadPrompt.close();
});

document.querySelector("#leave-btn").addEventListener("click", () => {
  leaving = true;
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "leave" }));
    socket.close();
  } else {
    leaveToHome();
  }
});

// Keep the latest line above the phone keyboard.
if (window.visualViewport) {
  visualViewport.addEventListener("resize", () => {
    if (inRoom && document.activeElement === messageInput) scrollDown();
  });
}
messageInput.addEventListener("focus", () => {
  if (!window.matchMedia("(max-width: 720px)").matches) return;
  setTimeout(scrollDown, 120);
});

window.addEventListener("pagehide", () => {
  if (leaving || !socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "clear" }));
});
