// Desktop controls. Minimize keeps the connection; closing a chat asks first.
const messenger = document.querySelector("#messenger");
const task = document.querySelector("#task");
const info = document.querySelector("#info");
const statusText = document.querySelector("#status-text");
const buzzMenu = document.querySelector("#buzz-menu");
const presence = document.querySelector("#presence");
let audio = null;
let soundOn = false;
let lastBuzz = -Infinity;
let lastShake = -Infinity;

function updateDesktop(view) {
  messenger.classList.toggle("chatting", view === chatView);
  presence.textContent = "Online";
  presence.classList.remove("offline");
  buzzMenu.textContent = inRoom ? "Send BUZZ!" : "Test BUZZ!";
  buzzMenu.disabled = false;
  for (const item of document.querySelectorAll("[data-action=create], [data-action=join]")) {
    item.disabled = inRoom || item.dataset.action === view.id;
  }
  statusText.textContent = {
    home: "BRB, mom needs the phone line.",
    create: "Your crush is online. Act normal.",
    join: "Please leave your dial-up modem at the door.",
    chat: "Refreshing clears the chat for everyone!",
  }[view.id];
  resetPicker();
  if (inRoom) chime([523, 784]);
}

function isPhone() {
  return matchMedia("(max-width: 720px)").matches;
}

function minimize(hidden) {
  // Phones are already full-screen. Keep the window open.
  if (isPhone()) {
    messenger.hidden = false;
    return;
  }
  closePicker();
  messenger.hidden = hidden;
  task.classList.toggle("minimized", hidden);
  if (!hidden) {
    task.classList.remove("unread");
    if (inRoom) scrollDown();
  }
}

function showInfo(title, text, confirm = "OK") {
  document.querySelector("#info-title").textContent = title;
  document.querySelector("#info-text").textContent = text;
  document.querySelector("#info-ok").textContent = confirm;
  info.showModal();
}

info.querySelector(".close").onclick = () => info.close();
document.querySelector("#info-ok").onclick = () => {
  info.close();
  if (info.dataset.leaving) {
    document.querySelector("#leave-btn").click();
    minimize(true);
  }
};
info.onclose = () => delete info.dataset.leaving;

function chime(notes) {
  if (!soundOn || !audio) return;
  notes.forEach((frequency, index) => {
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    const start = audio.currentTime + index * .09;
    tone.frequency.value = frequency;
    tone.type = "triangle";
    volume.gain.setValueAtTime(.09, start);
    volume.gain.exponentialRampToValueAtTime(.0001, start + .23);
    tone.connect(volume).connect(audio.destination);
    tone.start(start);
    tone.stop(start + .24);
  });
}

function toggleSound() {
  if (!window.AudioContext) {
    showInfo("Sound card not found", "Your browser doesn’t support sound effects.");
    return;
  }
  audio ??= new AudioContext();
  audio.resume();
  soundOn = !soundOn;
  const label = soundOn ? "Turn sound off" : "Turn sound on";
  const speaker = document.querySelector(".tray button");
  speaker.textContent = soundOn ? "🔊" : "🔇";
  speaker.title = label;
  speaker.setAttribute("aria-label", label);
  document.querySelector("#actions-menu [data-action=sound]").textContent = label;
  chime([523, 659, 784]);
}

function notifyMessage(kind) {
  if (messenger.hidden) task.classList.add("unread");
  if (kind !== "buzz") chime([784, 1047]);
}

function playBuzz() {
  if (performance.now() - lastShake < 1500) return;
  lastShake = performance.now();
  chime([220, 165, 220]);
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    messenger.animate(
      ["none", "translate(6px,-4px)", "translate(-6px,4px)", "translate(4px,3px)", "none"]
        .map(transform => ({ transform })),
      { duration: 130, iterations: 3 }
    );
  }
}

function buzz() {
  if (!inRoom) {
    playBuzz();
    statusText.textContent = "BUZZ! Your modem just filed a complaint.";
  } else if (socket?.readyState === WebSocket.OPEN && performance.now() - lastBuzz > 3000) {
    lastBuzz = performance.now();
    sendSecret(packMessage(3, new Uint8Array()));
  }
}

const actions = {
  restore: () => minimize(false),
  minimize: () => minimize(true),
  task: () => minimize(!messenger.hidden),
  maximize() {
    if (isPhone()) return;
    const full = messenger.classList.toggle("maximized");
    const button = document.querySelector("#maximize");
    button.title = full ? "Restore size" : "Maximize";
    button.setAttribute("aria-label", button.title);
    button.textContent = full ? "❐" : "□";
  },
  close() {
    if (inRoom) {
      info.dataset.leaving = "yes";
      showInfo(
        "Going AFK?",
        isPhone()
          ? "Leave this room and go back home?"
          : "Close Messenger and leave this room?\nMinimize instead to stay connected.",
        "Leave room",
      );
    } else if (isPhone()) {
      show(homeView);
    } else {
      show(homeView);
      minimize(true);
    }
  },
  create: () => document.querySelector("#create-btn").click(),
  join: () => document.querySelector("#join-btn").click(),
  buzz,
  sound: toggleSound,
  wallpaper: () => document.querySelector("#desktop").classList.toggle("dusk"),
  bin: () => showInfo("Recycle Bin", "1 item found:\n\nmy_dignity_after_sending_hey_3_times.zip\n\nThis item is too damaged to restore."),
  about: () => showInfo("My Computer", "Buzz! Messenger • 2005 Edition\n\nProcessor: One very tired hamster\nMemory: Every embarrassing thing you said in class\nConnection: Two cans and a string"),
  help: () => showInfo("Read Me.txt", "Create a room and share its 6-digit code with a friend. To join, enter the code and your name.\n\nAnyone with the code can join. Refreshing or losing a connection clears the chat for everyone.\n\nUse the smiley for emoji, Photo for images up to 10 MB, and BUZZ! to shake the room. Type /help in the chat for dice, whispers, and confetti. Please annoy responsibly."),
};

function closeMenus() {
  for (const button of document.querySelectorAll(".menubar [aria-expanded=true], #start[aria-expanded=true]")) {
    button.setAttribute("aria-expanded", "false");
    document.getElementById(button.getAttribute("aria-controls")).hidden = true;
  }
}

document.addEventListener("click", event => {
  const trigger = event.target.closest(".menubar [aria-controls], #start");
  const open = trigger?.getAttribute("aria-expanded") === "false";
  closeMenus();
  if (open) {
    trigger.setAttribute("aria-expanded", "true");
    document.getElementById(trigger.getAttribute("aria-controls")).hidden = false;
  }
  const button = event.target.closest("button[data-action]");
  if (button) actions[button.dataset.action]();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeMenus();
});
messenger.querySelector(".titlebar").ondblclick = event => {
  if (!event.target.closest("button")) actions.maximize();
};

function updateClock() {
  document.querySelector("#clock").textContent = formatTime(new Date());
}
updateClock();
setInterval(updateClock, 10000);
