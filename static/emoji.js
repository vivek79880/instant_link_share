// Load bundled Emojibase data only when the smiley is opened.
const picker = document.querySelector("#emoji-picker");
const pickerButton = document.querySelector("#emoji-btn");
const search = document.querySelector("#emoji-search");
const tone = document.querySelector("#tone");
const categories = document.querySelector("#categories");
const grid = document.querySelector("#emoji-grid");
const pickerLabel = document.querySelector("#emoji-label");
const groups = [
  ["🕘", "Recent"], ["😀", "Smileys & feelings"], ["👋", "People"],
  ["🐵", "Animals & nature"], ["🍔", "Food & drink"], ["🚗", "Travel"],
  ["⚽", "Activities"], ["💡", "Objects"], ["💕", "Symbols"], ["🏁", "Flags"],
];
let catalog = [];
let recent = [];
let category = 1;

function pickerItem(icon, label) {
  const button = document.createElement("button");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.textContent = icon;
  return button;
}

groups.forEach(([icon, label], index) => {
  const tab = pickerItem(icon, label);
  tab.onclick = () => {
    search.value = "";
    category = index;
    renderEmoji();
  };
  categories.append(tab);
});

function renderEmoji() {
  const query = search.value.trim().toLowerCase();
  const words = query.split(/\s+/);
  const results = query ? catalog.filter(([icon, , name, tags]) => {
    const keywords = `${icon} ${name} ${tags}`.toLowerCase();
    return words.every(word => keywords.includes(word));
  }) : category === 0 ? recent : catalog.filter(item => item[1] === category);

  [...categories.children].forEach((tab, i) => {
    tab.setAttribute("aria-pressed", String(!query && i === category));
  });
  pickerLabel.textContent = query ? "Search results" : groups[category][1];
  if (!results.length) pickerLabel.textContent = query ? "No matches. Try “laugh” or “heart”." : "Your recent emoji will appear here.";

  const buttons = document.createDocumentFragment();
  for (const [icon, , name, , skins] of results) {
    const symbol = skins?.[tone.selectedIndex - 1] || icon;
    buttons.append(pickerItem(symbol, name));
  }
  grid.replaceChildren(buttons);
  grid.scrollTop = 0;
}

async function openPicker() {
  picker.hidden = false;
  pickerButton.setAttribute("aria-expanded", "true");
  search.value = "";
  category = recent.length ? 0 : 1;
  if (!catalog.length) {
    pickerLabel.textContent = "Loading emoji…";
    try {
      const response = await fetch("/emoji.json");
      if (!response.ok) throw new Error();
      catalog = await response.json();
    } catch {
      pickerLabel.textContent = "Couldn’t load emoji. Reopen to try again.";
      return;
    }
  }
  renderEmoji();
}

function closePicker() {
  picker.hidden = true;
  pickerButton.setAttribute("aria-expanded", "false");
}

function resetPicker() {
  closePicker();
  recent = [];
  search.value = "";
  grid.replaceChildren();
}

grid.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || messageInput.disabled) return;
  const symbol = button.textContent;
  const { selectionStart: start, selectionEnd: end } = messageInput;
  if (messageInput.value.length - (end - start) + symbol.length > messageInput.maxLength) {
    pickerLabel.textContent = "Message full. Delete some text first.";
    return;
  }
  messageInput.setRangeText(symbol, start, end, "end");
  const item = [symbol, 0, button.title];
  recent = [item, ...recent.filter(entry => entry[0] !== symbol)].slice(0, 32);
  if (!matchMedia("(pointer: coarse)").matches) messageInput.focus({ preventScroll: true });
});

pickerButton.onclick = () => picker.hidden ? openPicker() : closePicker();
search.oninput = tone.onchange = renderEmoji;
search.onkeydown = event => {
  if (event.key === "Enter") {
    event.preventDefault();
    grid.firstElementChild?.click();
  }
};
document.addEventListener("click", event => {
  if (!picker.contains(event.target) && !pickerButton.contains(event.target)) closePicker();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !picker.hidden) {
    closePicker();
    pickerButton.focus();
  }
});
