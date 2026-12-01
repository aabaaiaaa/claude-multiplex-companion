import { Connection } from "./connection.js";
import { applyDelta } from "./conversation-delta.js";
import { appFeatures } from "./desktop-features.js";
import { desktopTooOld, MIN_DESKTOP_VERSION } from "./desktop-version.js";
import { formatText } from "./format.js";
import { imagesAppError, imagesComposerChanged, imagesFeatures, imagesStatus, requestImage, setupImages, takeImageMessage } from "./images.js";
import { setupScreenLock } from "./screen-lock-ui.js";
import { relayPausedText } from "./turn.js";
import { closeViewer } from "./viewer.js";
import { BUILD_INFO } from "./version.js";

const $ = sel => document.querySelector(sel);

const STATUS_TEXT = {
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
  ended: "Not connected",
  unpaired: "Not paired",
  locked: "Locked",
  enrolling: "Locked",
  confirming: "Confirm on computer",
};

const ENDED_TEXT = {
  replaced: "This page was replaced: this phone connected to the app again, from another tab or browser. To use this one instead, scan a new code in claude-multiplex.",
  refused: "The app turned this code down: it may have expired, or been used already. Each code works once, for under a minute. Scan a new one in claude-multiplex.",
  notConfirmed: "The computer didn't confirm this phone, so the pairing ended. To pair, scan a new code in claude-multiplex, check its code matches the one here, and press This is my phone there.",
  lockRefused: "The app didn't let this phone in: its screen lock couldn't be checked. To connect again, end the pairing in claude-multiplex, then scan a new code.",
  unverified: "Whatever answered couldn't prove it's the app this phone paired with, so this page stopped. Scan a new code in claude-multiplex.",
  disconnected: "Pairing ended in the app. To connect again, scan the code in claude-multiplex.",
  unavailable: "Pairing ended: the app isn't reachable, or it was closed. To connect again, scan the code in claude-multiplex.",
};

/** The hint when a direct connection stalls, by which network stops it (`Connection`'s `onTrouble`). */
const TROUBLE = {
  computer: "Having trouble connecting? The computer's network stops phones reaching it directly. Try the computer on another network, such as home Wi-Fi without a VPN.",
  phone: "Having trouble connecting? This phone's network stops it reaching the computer directly. Try mobile data or a different Wi-Fi network.",
  both: "Having trouble connecting? Neither network lets the two reach each other directly. Try the computer on another network, such as home Wi-Fi without a VPN, and this phone on mobile data or a different Wi-Fi network.",
  default: "Having trouble connecting? If this phone is on the same Wi-Fi as your computer, try mobile data or a different Wi-Fi network: some networks stop devices on them reaching each other.",
};

const state = {
  sessions: [],
  openId: null,
  /** The last full live-window `conversation` message, which a `conversationDelta` builds on. */
  liveConversation: null,
  /** A whole conversation was asked for and hasn't arrived: unfitting deltas wait for it. */
  resyncing: false,
  cards: new Map(),
  answered: new Set(),
  status: "connecting",
  /** Prompts sent but not yet in the transcript, per session: { text, after, sentAt }, where
   *  `after` is the newest turn number shown when it was sent. */
  ghosts: new Map(),
  /** The open session's live window from the app: its latest turns, rolling forward. */
  entries: [],
  /** Turns before the live window, loaded by scrolling up; dropped again once you're back at the
   *  end and the window moves on, so the chat doesn't keep growing. */
  earlier: [],
  /** Whether there are turns before the first one shown, and whether a page of them is on its way. */
  moreEarlier: false,
  loadingEarlier: false,
  /** The turn number the page on its way was asked to end before. */
  requestedBefore: null,
  /** When Claude's last reply came, what it was, and when you last typed or sent. */
  lastResponseAt: null,
  responseKey: null,
  lastActiveAt: 0,
  /** Sessions that started needing you since you last looked at them on this page. */
  unseen: new Set(),
  /** Whether the app lets this phone open images; it says so in welcome, and again if that changes. */
  images: false,
  /** Whether a full path written without backticks also counts as an image (desktop-features.js). */
  plainPaths: false,
  /** Whether the app lists the files a name matches, to pick one (desktop-features.js). */
  imageChoices: false,
  /** Reconnected with a session open, until the first list says whether it's still there. */
  reopening: false,
  /** Whether the app takes `restartSession` for a row with `certError` (desktop-features.js). */
  certRestart: false,
  /** Whether the app types `picks`, for several questions where one is ticked (desktop-features.js). */
  mixedQuestions: false,
  /** The session a restart was asked for, until its row's `certError` goes. */
  restarting: null,
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The app's phone button icon, as the app draws it. */
function phoneIcon() {
  const i = el("span", "icon-phone");
  i.setAttribute("role", "img");
  i.setAttribute("aria-label", "phone");
  return i;
}

function showScreen(name) {
  for (const s of document.querySelectorAll(".screen")) s.hidden = !s.classList.contains(`screen-${name}`);
  const inChat = name === "chat";
  $(".back").hidden = !inChat;
  $(".composer").hidden = !inChat;
  if (!inChat) $(".title").textContent = "Sessions";
  renderJumps();
  renderUnseen();
}

let toastTimer = null;
function toast(text) {
  const t = $(".toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

const openRow = () => state.sessions.find(s => s.id === state.openId);

// ---- Session list -----------------------------------------------------------

/** The sessions in the app's sidebar groups: the rows come in its order, so each group's are together. */
function grouped(sessions) {
  const groups = [];
  for (const s of sessions) {
    if (groups.at(-1)?.key !== s.groupKey) groups.push({ key: s.groupKey, label: s.group, sessions: [] });
    groups.at(-1).sessions.push(s);
  }
  return groups;
}

function renderList() {
  const list = $(".session-list");
  list.replaceChildren();
  // Not connected, the page holds no sessions: it says why, not that there are none.
  if (state.status !== "connected") {
    list.append(el("p", "loading", STATUS_TEXT[state.status]));
    $(".empty").hidden = true;
    renderUnseen();
    return;
  }
  for (const g of grouped(state.sessions)) {
    const section = el("section", "session-group");
    const heading = el("h2", "session-group-label", g.label);
    heading.append(el("span", "session-group-count", ` (${g.sessions.length})`));
    const rows = el("ul", "session-rows");
    section.append(heading, rows);
    list.append(section);
    for (const s of g.sessions) renderRow(rows, s);
  }
  $(".empty").hidden = state.sessions.length > 0;
  renderUnseen();
}

function renderRow(rows, s) {
  const li = el("li");
  li.dataset.id = s.id;
  li.dataset.pending = s.pending ? "1" : "0";
  li.dataset.live = s.live ? "1" : "0";
  li.dataset.unseen = state.unseen.has(s.id) ? "1" : "0";
  const name = el("span", "name", s.name);
  const badges = el("span", "badges");
  if (state.unseen.has(s.id)) badges.append(el("span", "badge badge-new", "new"));
  if (s.pending) badges.append(el("span", "badge badge-pending", "needs you"));
  badges.append(el("span", "badge badge-status", s.status));
  li.append(name, badges);
  // A finished turn still running work says what, under the row.
  if (s.detail) li.append(el("span", "detail", s.detail));
  li.addEventListener("click", () => openSession(s.id));
  rows.append(li);
}

const inChat = () => !$(".screen-chat").hidden;
/** The session in front of you: open, with the page on screen. */
const looking = id => id === state.openId && inChat() && document.visibilityState === "visible";

/** Inside a session, the menu says how many others have something new. */
function renderUnseen() {
  const others = [...state.unseen].filter(id => id !== state.openId).length;
  $(".menu-sessions").textContent = others ? `Sessions (${others} new)` : "Sessions";
  if (others && inChat()) $(".menu-button").dataset.unseen = "1";
  else delete $(".menu-button").dataset.unseen;
}

/** Back on screen while in a session: it's been seen. */
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && inChat() && state.unseen.delete(state.openId)) renderList();
});

// ---- Chat --------------------------------------------------------------------

function openSession(id) {
  state.openId = id;
  state.liveConversation = null;
  state.resyncing = true;
  if (state.unseen.delete(id)) renderList();
  state.entries = [];
  state.earlier = [];
  state.moreEarlier = false;
  state.loadingEarlier = false;
  state.lastResponseAt = null;
  state.responseKey = null;
  // Opening a session isn't typing: an earlier reply's age shows as soon as the conversation arrives.
  state.lastActiveAt = 0;
  renderSince();
  $(".title").textContent = openRow()?.name ?? "Session";
  $(".chat").replaceChildren(el("p", "loading", "Loading…"));
  showScreen("chat");
  renderComposer();
  fitInput();
  connection.send({ type: "openSession", sessionId: id });
}

function closeSession() {
  state.openId = null;
  state.liveConversation = null;
  state.resyncing = false;
  state.reopening = false;
  draft = null;
  connection.send({ type: "closeSession" });
  showScreen("list");
}

// ---- Not connected: nothing from the app is shown or kept ----------------------

/** What was typed in the prompt box when the link dropped, `{ sessionId, text }`: kept out of the
 *  page while not connected, and put back once that session is open again. */
let draft = null;

/** Clears everything the app sent, and what was typed, from the page and from `state`; keeps only
 *  the open session's id, to open it again on reconnecting. `keepDraft`: hold what was typed for
 *  then, outside the page. */
function wipe({ keepDraft = false } = {}) {
  const input = $(".prompt-input");
  if (keepDraft && state.openId && input.value) draft ??= { sessionId: state.openId, text: input.value };
  if (!keepDraft) draft = null;
  input.value = "";
  state.sessions = [];
  state.cards.clear();
  state.answered.clear();
  state.ghosts.clear();
  state.liveConversation = null;
  state.resyncing = false;
  state.entries = [];
  state.earlier = [];
  state.moreEarlier = false;
  state.loadingEarlier = false;
  state.requestedBefore = null;
  state.lastResponseAt = null;
  state.responseKey = null;
  state.lastActiveAt = 0;
  state.unseen.clear();
  state.images = false;
  state.plainPaths = false;
  state.imageChoices = false;
  state.certRestart = false;
  state.restarting = null;
  state.resuming = null;
  state.reopening = false;
  $(".session-list").replaceChildren();
  $(".empty").hidden = true;
  $(".chat").replaceChildren();
  renderCard(null);
  $(".prompt-reason").textContent = "";
  $(".prompt-reason").hidden = true;
  $(".resume").hidden = true;
  $(".cert-restart").hidden = true;
  $(".composer").hidden = true;
  renderUsage(null);
  $(".since").textContent = "";
  renderSince();
  clearTimeout(toastTimer);
  $(".toast").textContent = "";
  $(".toast").hidden = true;
  $(".title").textContent = state.openId ? "Session" : "Sessions";
  renderUnseen();
  fitInput();
}

/** While the page looks for the app again: the screen it was on, saying so, with nothing else. */
function showWaiting() {
  if (state.openId) {
    showScreen("chat");
    $(".composer").hidden = true;
    $(".title").textContent = "Session";
    $(".chat").replaceChildren(el("p", "loading", STATUS_TEXT[state.status]));
  } else if (!$(".screen-list").hidden || !$(".screen-locked").hidden || !$(".screen-enrol").hidden) {
    showScreen("list");
    renderList();
  }
  renderJumps();
}

/** The first list after reconnecting: the session open before is open again if it's still there,
 *  with what was typed for it; else the list. */
function reopened() {
  state.reopening = false;
  const held = draft;
  draft = null;
  if (!openRow()) {
    closeSession();
    return;
  }
  if (held?.sessionId === state.openId && !$(".prompt-input").value) {
    $(".prompt-input").value = held.text;
    fitInput();
  }
}

const promptKey = text => text.replace(/\s+/g, " ").trim();
/** Whether a transcript prompt is this sent text: the same, or holding the start of a long one,
 *  as a paste can be stored with more around it. */
function isPrompt(prompt, text) {
  const a = promptKey(prompt);
  const b = promptKey(text);
  return a === b || (b.length >= 20 && a.includes(b.slice(0, 80)));
}
const newestIndex = entries => entries.reduce((n, t) => Math.max(n, t.index), -1);

/** A ghost goes once a turn newer than any shown when it was sent holds its prompt, or once a
 *  ghost sent after it has gone: prompts reach the transcript in the order sent. */
function settleGhosts(sessionId, entries) {
  const ghosts = state.ghosts.get(sessionId);
  if (!ghosts) return;
  const used = new Set();
  const landed = ghosts.map(g => {
    const turn = entries.find(t => t.index > g.after && !used.has(t.index) && t.prompt && isPrompt(t.prompt, g.text));
    if (!turn) return false;
    used.add(turn.index);
    return true;
  });
  const last = landed.lastIndexOf(true);
  const left = ghosts.slice(last + 1);
  if (left.length) state.ghosts.set(sessionId, left);
  else state.ghosts.delete(sessionId);
}

const nearEnd = () => window.innerHeight + window.scrollY >= document.body.scrollHeight - 80;

/** Draws the earlier turns, then the live window, then pending prompts. `keepPlace`: turns were
 *  added above, so the view stays on what you were reading rather than jumping. */
function renderChat({ keepPlace = false } = {}) {
  const entries = [...state.earlier, ...state.entries];
  const chat = $(".chat");
  const nearBottom = !keepPlace && nearEnd();
  const heightBefore = document.documentElement.scrollHeight;
  chat.replaceChildren();
  if (state.moreEarlier || state.loadingEarlier) {
    const top = el("button", "earlier", state.loadingEarlier ? "Loading earlier turns…" : "Show earlier turns");
    top.type = "button";
    top.disabled = state.loadingEarlier;
    top.addEventListener("click", loadEarlier);
    chat.append(top);
  }
  const ghosts = state.ghosts.get(state.openId) ?? [];
  if (entries.length === 0 && ghosts.length === 0) chat.append(el("p", "loading", "Nothing in this conversation yet."));
  for (const turn of entries) {
    if (turn.prompt) chat.append(el("div", "you", turn.prompt));
    const replyFrom = chat.childElementCount;
    for (const item of turn.items) {
      if (item.kind === "text") {
        const text = el("div", "claude");
        text.dataset.turn = String(turn.index);
        text.append(...formatText(item.text, { images: state.images, plainPaths: state.plainPaths }));
        chat.append(text);
      }
      else if (item.kind === "tools") {
        const details = el("details", "tools");
        const n = item.labels.length;
        details.append(el("summary", "", `${n} tool call${n === 1 ? "" : "s"}`));
        const ul = el("ul");
        for (const label of item.labels) ul.append(el("li", "", label));
        details.append(ul);
        chat.append(details);
      }
    }
    chat.children[replyFrom]?.classList.add("reply-start");
  }
  for (const g of ghosts) {
    const note = el("span", "ghost-note");
    note.dataset.sentAt = String(g.sentAt);
    chat.append(el("div", "you ghost", g.text), note);
  }
  renderGhostNotes();
  if (keepPlace) window.scrollBy(0, document.documentElement.scrollHeight - heightBefore);
  else if (nearBottom) window.scrollTo(0, document.body.scrollHeight);
  renderJumps();
}

/** Takes the app's list of what it lets this phone do; a change redraws the chat, so the
 *  image buttons appear or go. */
function setImages(features) {
  const { images, plainPaths, imageChoices } = appFeatures(features);
  state.imageChoices = imageChoices;
  if (images === state.images && plainPaths === state.plainPaths) return;
  state.images = images;
  state.plainPaths = plainPaths;
  if (state.openId) renderChat({ keepPlace: true });
}

/** A new live window. Back at the end, the earlier turns go and the chat rolls on; scrolled up
 *  reading, they stay, and turns the window has moved past join them, so nothing you were
 *  reading vanishes from the middle. */
function takeLiveWindow(entries, hasEarlier) {
  const firstLive = entries[0]?.index ?? Infinity;
  if (nearEnd() || !state.entries.length) {
    state.earlier = [];
    state.moreEarlier = !!hasEarlier;
    state.loadingEarlier = false;
  } else {
    const passed = state.entries.filter(t => t.index < firstLive && !state.earlier.some(e => e.index === t.index));
    if (passed.length && !state.earlier.length) state.moreEarlier = state.moreEarlier || !!hasEarlier;
    state.earlier = [...state.earlier, ...passed].filter(t => t.index < firstLive);
    if (!state.earlier.length) state.moreEarlier = !!hasEarlier;
  }
  state.entries = entries;
}

/** Asks for the page of turns before the first one shown. */
function loadEarlier() {
  if (!state.openId || !state.moreEarlier || state.loadingEarlier) return;
  const first = state.earlier[0] ?? state.entries[0];
  if (!first) return;
  if (!connection.send({ type: "loadEarlier", sessionId: state.openId, before: first.index })) {
    toast(NOT_CONNECTED);
    return;
  }
  state.loadingEarlier = true;
  state.requestedBefore = first.index;
  renderChat({ keepPlace: true });
}

/** A page of earlier turns: added above, keeping your place. */
function takeEarlier(m) {
  if (m.sessionId !== state.openId || m.before !== state.requestedBefore) return;
  const page = Array.isArray(m.entries) ? m.entries : [];
  const shown = new Set([...state.earlier, ...state.entries].map(t => t.index));
  state.earlier = [...page.filter(t => !shown.has(t.index)), ...state.earlier];
  state.moreEarlier = !!m.hasEarlier && page.length > 0;
  state.loadingEarlier = false;
  renderChat({ keepPlace: true });
}

// Scrolling to the top fetches the turns before it.
window.addEventListener("scroll", () => {
  if (window.scrollY < 80 && state.openId && !$(".screen-chat").hidden) loadEarlier();
}, { passive: true });

// ---- Jumping to Claude's last response, and to the end ---------------------------

/** Within this of the bottom counts as at the end. */
const AT_END_PX = 24;

/** Where Claude's last reply begins: its first text or tool calls, not its final line. */
const lastReply = () => [...document.querySelectorAll(".chat .reply-start")].at(-1) ?? null;
const atEnd = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - AT_END_PX;

/** ↑ once you're below the start of Claude's last reply; ↓ until you're at the end. */
function renderJumps() {
  const inChat = !!state.openId && !$(".screen-chat").hidden;
  const reply = inChat ? lastReply() : null;
  const headerBottom = $(".top").getBoundingClientRect().bottom;
  $(".jump-reply").hidden = !reply || reply.getBoundingClientRect().top >= headerBottom;
  $(".jump-end").hidden = !inChat || atEnd();
}

$(".jump-reply").addEventListener("click", () => {
  const reply = lastReply();
  if (!reply) return;
  const top = reply.getBoundingClientRect().top + window.scrollY - $(".top").offsetHeight - 8;
  window.scrollTo({ top, behavior: "smooth" });
});
$(".jump-end").addEventListener("click", () => {
  window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
});
window.addEventListener("scroll", renderJumps, { passive: true });
window.addEventListener("resize", renderJumps);

// ---- Composer: the prompt card and the prompt box ---------------------------

const NOT_CONNECTED = "Not connected. Try again once it reconnects.";

function answer(card, choice) {
  if (!connection.send({ type: "answer", sessionId: state.openId, cardId: card.id, choice })) {
    toast(NOT_CONNECTED);
    return;
  }
  state.answered.add(card.id);
  for (const b of $(".card").querySelectorAll("button, input")) b.disabled = true;
}

/** A question the app asks itself before acting for this phone, such as the over-budget
 *  reminder before it starts a session: the first option goes ahead, the last doesn't. */
function confirmCard(card) {
  const box = el("div");
  box.append(el("p", "card-title", card.title), el("p", "card-body", card.body));
  const row = el("div", "choices");
  card.options.forEach((o, index) => {
    const b = el("button", index === card.options.length - 1 ? "choice choice-no" : "choice", o.label);
    b.type = "button";
    b.addEventListener("click", () => answer(card, { kind: "option", index }));
    row.append(b);
  });
  box.append(row);
  return box;
}

function permissionCard(card) {
  const box = el("div");
  box.append(el("p", "card-title", `Allow ${card.toolName}?`), el("pre", "summary", card.summary));
  const row = el("div", "choices");
  card.options.forEach((o, index) => {
    const b = el("button", index === card.options.length - 1 ? "choice choice-no" : "choice", o.label);
    b.type = "button";
    b.addEventListener("click", () => answer(card, { kind: "option", index }));
    row.append(b);
  });
  box.append(row);
  return box;
}

/** Claude's plan, and the menu Claude Code shows for it as the app read it off the screen: each
 *  choice a button, and the feedback entry (`input`) a text box. */
function planCard(card) {
  const box = el("div");
  box.append(el("p", "card-title", "Claude's plan"));
  const plan = el("div", "plan");
  plan.append(...formatText(card.plan));
  box.append(plan);
  if (card.cut) box.append(el("p", "card-body plan-cut", "The plan is longer than this. The rest is in the app."));
  card.options.forEach((o, index) => {
    if (o.input) {
      const other = el("form", "other");
      const input = el("input", "other-input");
      input.placeholder = o.label;
      input.setAttribute("aria-label", o.label);
      const send = el("button", "other-send", "Send");
      send.type = "submit";
      other.append(input, send);
      other.addEventListener("submit", e => {
        e.preventDefault();
        const text = input.value.trim();
        if (text) answer(card, { kind: "text", text });
      });
      box.append(other);
      return;
    }
    const b = el("button", "option");
    b.type = "button";
    b.append(optionLabel(o));
    b.addEventListener("click", () => answer(card, { kind: "option", index }));
    box.append(b);
  });
  return box;
}

/** A card this page doesn't know, from a newer app: it's answered there. */
function unknownCard() {
  return el("p", "card-body", "Answer this prompt in the app.");
}

function optionLabel(o) {
  const text = el("span", "option-text");
  text.append(el("span", "option-label", o.label));
  if (o.description) text.append(el("span", "option-description", o.description));
  return text;
}

function singleQuestion(card, q) {
  const box = el("div");
  if (q.header) box.append(el("p", "card-header", q.header));
  box.append(el("p", "card-title", q.question));
  q.options.forEach((o, index) => {
    const b = el("button", "option");
    b.type = "button";
    b.append(optionLabel(o));
    b.addEventListener("click", () => answer(card, { kind: "option", index }));
    box.append(b);
  });
  const other = el("form", "other");
  const input = el("input", "other-input");
  input.placeholder = "Or type your own answer";
  const send = el("button", "other-send", "Send");
  send.type = "submit";
  other.append(input, send);
  other.addEventListener("submit", e => {
    e.preventDefault();
    const text = input.value.trim();
    if (text) answer(card, { kind: "text", text });
  });
  box.append(other);
  return box;
}

/** Several questions where one is ticked: answered only with `picks`, which only an app that says
 *  `mixedQuestions` types. */
const mixesTicks = card => card.questions.length > 1 && card.questions.some(q => q.multiSelect);

function choiceQuestions(card) {
  const form = el("form");
  const one = card.questions.length === 1;
  card.questions.forEach((q, n) => {
    const set = el("fieldset");
    if (q.header) set.append(el("legend", "card-header", q.header));
    set.append(el("p", "card-title", q.question));
    q.options.forEach((o, index) => {
      const label = el("label", "pick");
      const input = el("input");
      input.type = one || q.multiSelect ? "checkbox" : "radio";
      input.name = `q${n}`;
      input.value = String(index);
      label.append(input, optionLabel(o));
      set.append(label);
    });
    form.append(set);
  });
  const submit = el("button", "submit", "Submit");
  submit.type = "submit";
  const picked = n => [...form.querySelectorAll(`input[name="q${n}"]:checked`)].map(i => Number(i.value));
  const ready = () => one || card.questions.every((_, n) => picked(n).length > 0);
  submit.disabled = !ready();
  form.addEventListener("change", () => { submit.disabled = !ready(); });
  form.addEventListener("submit", e => {
    e.preventDefault();
    if (mixesTicks(card)) answer(card, { kind: "picks", picks: card.questions.map((_, n) => picked(n)) });
    else {
      const indices = one ? picked(0) : card.questions.map((_, n) => picked(n)[0]);
      if (indices.length) answer(card, { kind: "options", indices });
    }
  });
  form.append(submit);
  return form;
}

function renderCard(card) {
  const box = $(".card");
  box.hidden = !card;
  // Already showing this card: rebuilding it would lose your place in it and anything typed.
  const key = card ? JSON.stringify([state.openId, card]) : "";
  if (box.dataset.key === key) {
    if (card && state.answered.has(card.id)) for (const b of box.querySelectorAll("button, input")) b.disabled = true;
    return;
  }
  box.dataset.key = key;
  box.replaceChildren();
  if (!card) return;
  if (card.kind === "permission") box.append(permissionCard(card));
  else if (card.kind === "confirm") box.append(confirmCard(card));
  else if (card.kind === "plan") box.append(planCard(card));
  else if (card.kind !== "question" || !Array.isArray(card.questions)) box.append(unknownCard());
  else if (mixesTicks(card) && !state.mixedQuestions) box.append(unknownCard());
  else if (card.questions.length === 1 && !card.questions[0].multiSelect) box.append(singleQuestion(card, card.questions[0]));
  else box.append(choiceQuestions(card));
  if (state.answered.has(card.id)) for (const b of box.querySelectorAll("button, input")) b.disabled = true;
}

/** Why the open session can't take a prompt now, or "" when it can. */
function promptBlock() {
  const row = openRow();
  return state.cards.has(state.openId)
    ? "Answer the prompt above first."
    : !row?.live
      ? (row?.canResume ? "This session isn't running. Start it to carry on." : "This session isn't running in the app.")
      : !row.canType
        ? "Answer the prompt in the app first."
        : "";
}

function renderComposer() {
  const row = openRow();
  const card = state.cards.get(state.openId) ?? null;
  renderCard(card);
  const reason = promptBlock();
  const canResume = !card && !row?.live && !!row?.canResume;
  $(".resume").hidden = !canResume;
  $(".resume").disabled = state.resuming === state.openId;
  $(".resume").textContent = state.resuming === state.openId ? "Starting…" : "Start this session";
  const canRestart = state.certRestart && !card && !!row?.live && !!row?.certError;
  $(".cert-restart").hidden = !canRestart;
  $(".restart").disabled = state.restarting === state.openId;
  $(".restart").textContent = state.restarting === state.openId ? "Restarting…" : "Restart session";
  const input = $(".prompt-input");
  input.disabled = !!reason;
  $(".send").disabled = !!reason;
  $(".prompt-reason").textContent = reason;
  $(".prompt-reason").hidden = !reason;
  imagesComposerChanged();
}

/** Sends `text` to the open session, shown faded until Claude has it; false if it didn't go. */
function submitPrompt(text) {
  if (!text || !state.openId) return false;
  if (!connection.send({ type: "sendPrompt", sessionId: state.openId, text })) {
    toast(NOT_CONNECTED);
    return false;
  }
  noteActivity();
  const ghosts = state.ghosts.get(state.openId) ?? [];
  ghosts.push({ text, after: newestIndex(state.entries), sentAt: Date.now() });
  state.ghosts.set(state.openId, ghosts);
  renderChat();
  return true;
}

$(".prompt-form").addEventListener("submit", e => {
  e.preventDefault();
  const input = $(".prompt-input");
  if (!submitPrompt(input.value.trim())) return;
  input.value = "";
  fitInput();
});

// A tap on an image Claude names opens it.
$(".chat").addEventListener("click", e => {
  const ref = e.target.closest(".image-ref");
  if (!ref || !state.openId) return;
  requestImage({ sessionId: state.openId, turn: Number(ref.closest(".claude")?.dataset.turn), ref: ref.dataset.ref });
});

$(".back").addEventListener("click", closeSession);

/** The box grows with what's typed, up to its CSS max-height, then scrolls. */
function fitInput() {
  const input = $(".prompt-input");
  // Hidden, it has no height to measure: leave it to its rows until it shows.
  if (!input.offsetParent) {
    input.style.height = "";
    return;
  }
  input.style.height = "auto";
  const border = input.offsetHeight - input.clientHeight;
  input.style.height = `${input.scrollHeight + border}px`;
  renderJumps();
}

/** How much of the page the phone's keyboard covers, as `--keyboard` for the footer. Android's
 *  Chrome shrinks the page for it instead (the viewport's interactive-widget), which leaves this 0;
 *  iPhones and other browsers draw the keyboard over the page, hiding the prompt box. */
function fitKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  // Pinch-zoomed, what's visible shrinks too, with no keyboard; a keyboard never changes the zoom.
  const zoomed = Math.abs(vv.scale - 1) > 0.01;
  const covered = zoomed ? 0 : Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  document.documentElement.style.setProperty("--keyboard", `${covered}px`);
}
window.visualViewport?.addEventListener("resize", fitKeyboard);
window.visualViewport?.addEventListener("scroll", fitKeyboard);

$(".prompt-input").addEventListener("input", () => {
  fitInput();
  noteActivity();
});

// ---- How long since Claude's last reply ---------------------------------------

/** Shown once neither a reply nor your typing has happened for this long. */
const QUIET_MS = 10_000;

function ago(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 1) return "just now";
  if (s === 1) return "1 second ago";
  if (s < 60) return `${s} seconds ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return m === 1 ? "1 minute ago" : `${m} minutes ago`;
  const h = Math.floor(m / 60);
  return h === 1 ? "over an hour ago" : `over ${h} hours ago`;
}

function renderSince() {
  const since = $(".since");
  const now = Date.now();
  const show = !!state.openId && state.lastResponseAt !== null
    && now - state.lastActiveAt >= QUIET_MS && now - state.lastResponseAt >= QUIET_MS;
  since.hidden = !show;
  if (show) since.textContent = `Last response from Claude ${ago(now - state.lastResponseAt)}`;
}

function noteActivity() {
  state.lastActiveAt = Date.now();
  renderSince();
}

/** Claude's latest reply, to tell a new one from a refresh, or from the window moving on. */
const replyKey = entries => {
  const turn = entries.at(-1);
  return turn ? `${turn.index}:${turn.items.length}:${JSON.stringify(turn.items.at(-1) ?? null)}` : "";
};

/** A conversation for the open session: a changed reply restarts the clock. `repliedAtMs`: when
 *  the app says Claude last replied, by the transcript, so a message that arrives late (the page
 *  was asleep) still dates it right. An app that doesn't send it leaves the first reply dated by
 *  the transcript's last write, and each later one by when it arrived here. */
function noteConversation(entries, mtimeMs, repliedAtMs) {
  const key = replyKey(entries);
  const now = Date.now();
  const changed = key !== state.responseKey;
  const first = state.responseKey === null;
  state.responseKey = key;
  // Never ahead of now, for a PC clock running ahead of this one.
  if (Number.isFinite(repliedAtMs)) state.lastResponseAt = Math.min(now, repliedAtMs);
  else if (changed) state.lastResponseAt = first && typeof mtimeMs === "number" ? Math.min(now, mtimeMs) : now;
  if (changed && !first) state.lastActiveAt = now;
  renderSince();
}

/** Each pending prompt's note counts up from when it was sent. */
function renderGhostNotes() {
  const now = Date.now();
  for (const note of document.querySelectorAll(".ghost-note")) {
    note.textContent = `Sent ${ago(now - Number(note.dataset.sentAt))}, waiting for Claude`;
  }
}

setInterval(() => {
  renderSince();
  renderGhostNotes();
}, 1000);

// ---- Text size -----------------------------------------------------------------

const SIZE_KEY = "cmx-companion-text-size";
const SIZES = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3];

function setTextSize(size, save = true) {
  state.textSize = size;
  document.documentElement.style.fontSize = `${16 * size}px`;
  $(".size-value").textContent = `${Math.round(size * 100)}%`;
  $(".size-down").disabled = size <= SIZES[0];
  $(".size-up").disabled = size >= SIZES.at(-1);
  if (save) try { localStorage.setItem(SIZE_KEY, String(size)); } catch { /* private mode */ }
  fitInput();
}

const stepSize = by => {
  const i = SIZES.indexOf(state.textSize);
  setTextSize(SIZES[Math.max(0, Math.min(SIZES.length - 1, (i < 0 ? SIZES.indexOf(1) : i) + by))]);
};
$(".size-down").addEventListener("click", () => stepSize(-1));
$(".size-up").addEventListener("click", () => stepSize(1));

$(".restart").addEventListener("click", () => {
  if (!connection.send({ type: "restartSession", sessionId: state.openId })) {
    toast(NOT_CONNECTED);
    return;
  }
  state.restarting = state.openId;
  renderComposer();
});

$(".resume").addEventListener("click", () => {
  if (!connection.send({ type: "resumeSession", sessionId: state.openId })) {
    toast(NOT_CONNECTED);
    return;
  }
  state.resuming = state.openId;
  renderComposer();
});

// ---- Keep screen on ----------------------------------------------------------

const WAKE_KEY = "cmx-companion-keep-awake";
/** With no touch, scroll or key for this long, the screen is let go, so an unlocked phone left
 *  alone locks itself as usual; the next touch holds it on again. */
const WAKE_IDLE_MS = 20 * 60_000;
let wakeLock = null;
let wakeIdle = null;
/** The idle time ran out, so the screen is let go until the next touch. */
let wakeIdled = false;

function restartWakeIdle() {
  clearTimeout(wakeIdle);
  wakeIdle = setTimeout(() => {
    wakeIdled = true;
    applyWakeLock();
  }, WAKE_IDLE_MS);
}

function onActivity() {
  if (!state.keepAwake) return;
  restartWakeIdle();
  if (wakeIdled) {
    wakeIdled = false;
    applyWakeLock();
  }
}

/** Holds the screen on while the page shows and is in use; the browser lets go whenever it's
 *  hidden, and the page does after `WAKE_IDLE_MS` with nothing done. */
async function applyWakeLock() {
  if (!state.keepAwake || wakeIdled) {
    const lock = wakeLock;
    wakeLock = null;
    await lock?.release().catch(() => {});
    return;
  }
  if (wakeLock || document.visibilityState !== "visible") return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch {
    setKeepAwake(false);
    toast("This browser won't keep the screen on");
  }
}

function setKeepAwake(on) {
  state.keepAwake = on;
  wakeIdled = false;
  if (on) restartWakeIdle();
  else clearTimeout(wakeIdle);
  try { localStorage.setItem(WAKE_KEY, on ? "1" : "0"); } catch { /* private mode */ }
  $(".menu-wake").setAttribute("aria-checked", String(on));
  applyWakeLock();
}

$(".menu-wake").hidden = !("wakeLock" in navigator);
$(".menu-wake").addEventListener("click", () => {
  setMenu(false);
  setKeepAwake(!state.keepAwake);
});
document.addEventListener("visibilitychange", () => {
  // Opened again: someone is looking at it.
  if (document.visibilityState === "visible") onActivity();
  applyWakeLock();
});
for (const type of ["pointerdown", "keydown", "touchstart"]) document.addEventListener(type, onActivity, { passive: true, capture: true });
// The chat's scroll doesn't bubble, so it's caught on the way down.
document.addEventListener("scroll", onActivity, { passive: true, capture: true });

// ---- Buzz when a session needs you -------------------------------------------------

const BUZZ_KEY = "cmx-companion-buzz";
const BUZZ_PATTERN = [200, 100, 200];
/** One buzz for several sessions needing you at once. */
const BUZZ_GAP_MS = 2000;

/** Your turn, by the app's rule: Claude asking, or done with nothing left running. */
const needsYou = s => s.awaiting === true;
/** The sessions that needed you at the last list; null until the first, which never buzzes. */
let needing = null;
let lastBuzz = 0;

/** Buzzes when a session starts needing you, not for one that already did. Browsers only let a
 *  page vibrate while it's on screen, and iPhones not at all. */
function noteNeeds(sessions) {
  const now = new Set(sessions.filter(needsYou).map(s => s.id));
  const fresh = needing === null ? [] : [...now].filter(id => !needing.has(id));
  needing = now;
  // Marked for the list, unless it's the one in front of you; buzz or not, as iPhones can't.
  for (const id of fresh) if (!looking(id)) state.unseen.add(id);
  const listed = new Set(sessions.map(s => s.id));
  for (const id of state.unseen) if (!listed.has(id)) state.unseen.delete(id);
  if (fresh.length) buzz();
}

function buzz() {
  if (!state.buzz || !("vibrate" in navigator) || document.visibilityState !== "visible") return;
  const t = Date.now();
  if (t - lastBuzz < BUZZ_GAP_MS) return;
  lastBuzz = t;
  try { navigator.vibrate(BUZZ_PATTERN); } catch { /* not allowed yet */ }
}

function setBuzz(on, save = true) {
  state.buzz = on;
  if (save) try { localStorage.setItem(BUZZ_KEY, on ? "1" : "0"); } catch { /* private mode */ }
  $(".menu-buzz").setAttribute("aria-checked", String(on));
}

$(".menu-buzz").hidden = !("vibrate" in navigator);
$(".menu-buzz").addEventListener("click", () => {
  setMenu(false);
  setBuzz(!state.buzz);
});

/** An error just after sending is the app refusing that prompt: take its ghost back off. */
function dropRefusedGhost() {
  const ghosts = state.ghosts.get(state.openId);
  const last = ghosts?.at(-1);
  if (!last || Date.now() - last.sentAt > 5000) return;
  ghosts.pop();
  if (!ghosts.length) state.ghosts.delete(state.openId);
  $(".prompt-input").value ||= last.text;
  fitInput();
  renderChat();
}

// ---- Today's spend ---------------------------------------------------------------

/** "42% of $12.40 today": today's spend against today's budget share, or nothing without one. */
function renderUsage(u) {
  const box = $(".usage");
  const ok = u && Number.isFinite(u.percent) && Number.isFinite(u.dailyUsd);
  box.hidden = !ok;
  if (!ok) {
    box.textContent = "";
    return;
  }
  box.textContent = `${Math.round(u.percent)}% of $${u.dailyUsd.toFixed(2)} today`;
  box.dataset.level = ["warn", "alert"].includes(u.level) ? u.level : "ok";
  box.title = "Today's spend, as a share of today's budget";
}

// ---- Messages from the app --------------------------------------------------

function onMessage(m) {
  switch (m.type) {
    case "sessions":
      state.sessions = Array.isArray(m.sessions) ? m.sessions : [];
      noteNeeds(state.sessions);
      if (state.resuming && state.sessions.find(s => s.id === state.resuming)?.live) state.resuming = null;
      if (state.restarting && !state.sessions.find(s => s.id === state.restarting)?.certError) state.restarting = null;
      renderList();
      if (state.reopening) reopened();
      if (state.openId) {
        const row = openRow();
        if (row) $(".title").textContent = row.name;
        renderComposer();
      }
      break;
    case "conversation":
      if (!Array.isArray(m.entries)) break;
      settleGhosts(m.sessionId, m.entries);
      if (m.sessionId !== state.openId) break;
      state.liveConversation = m;
      state.resyncing = false;
      noteConversation(m.entries, m.mtimeMs, m.lastResponseAtMs);
      takeLiveWindow(m.entries, m.hasEarlier);
      renderChat();
      break;
    case "conversationDelta": {
      if (!state.openId || m.sessionId !== state.openId) break;
      const full = applyDelta(state.liveConversation, m);
      if (full) onMessage(full);
      else if (!state.resyncing) {
        state.resyncing = true;
        connection.send({ type: "openSession", sessionId: state.openId });
      }
      break;
    }
    case "earlier":
      takeEarlier(m);
      break;
    case "prompt":
      if (m.card) state.cards.set(m.sessionId, m.card);
      else state.cards.delete(m.sessionId);
      if (m.sessionId === state.openId) renderComposer();
      break;
    case "welcome":
      setImages(m.features);
      state.certRestart = appFeatures(m.features).certRestart;
      state.mixedQuestions = appFeatures(m.features).mixedQuestions;
      if (state.openId) renderComposer();
      if (desktopTooOld(m.appVersion)) {
        const has = typeof m.appVersion === "string" && m.appVersion ? `version ${m.appVersion}` : "a version it doesn't say";
        $(".outdated-text").replaceChildren(
          `This page needs claude-multiplex ${MIN_DESKTOP_VERSION} or later, and the app on your computer is ${has}. Update the app, then pair again from its phone button (`,
          phoneIcon(), ").");
        connection.disconnect("outdated");
      }
      break;
    case "features":
      setImages(m.features);
      state.certRestart = appFeatures(m.features).certRestart;
      state.mixedQuestions = appFeatures(m.features).mixedQuestions;
      if (state.openId) renderComposer();
      imagesFeatures(m.features);
      break;
    case "usage":
      renderUsage(m.usage);
      break;
    case "image":
    case "imagePiece":
    case "imageDone":
      takeImageMessage(m);
      break;
    case "error":
      imagesAppError();
      dropRefusedGhost();
      state.resuming = null;
      state.restarting = null;
      toast(String(m.message ?? "Something went wrong"));
      if (state.openId) renderComposer();
      break;
  }
}

// ---- Connection details ----------------------------------------------------

const LOG_LIMIT = 300;
/** Lines older than this are cleared; the dialog says so. */
const LOG_AGE_MS = 5 * 60_000;
const logEntries = [];
let logExpiry = null;
/** The route the connection to the app takes, such as "direct"; null when there's none. */
let route = null;

const two = n => String(n).padStart(2, "0");
/** "14:03:27", in local time. */
const clockTime = ms => { const d = new Date(ms); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };
const logLines = () => logEntries.map(e => `${clockTime(e.at)}  ${e.text}`);
/** Kept apart from the log, so it outlasts the lines that are cleared. */
const routeLine = () => `Current route: ${(state.status === "connected" && route) || "not connected"}`;

/** Follows new lines while the newest is in view, so a screenshot shows the latest; scrolled up
 * to read older ones, it stays put. */
function renderLog() {
  const log = $(".diagnostics-log");
  const following = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
  log.textContent = logLines().join("\n");
  if (following) log.scrollTop = log.scrollHeight;
  $(".diagnostics-route").textContent = routeLine();
}

function pruneLog() {
  const cutoff = Date.now() - LOG_AGE_MS;
  while (logEntries.length && logEntries[0].at <= cutoff) logEntries.shift();
}

/** Clears the oldest line as it ages, not only when a new one arrives. */
function scheduleLogExpiry() {
  if (logExpiry || !logEntries.length) return;
  logExpiry = setTimeout(() => {
    logExpiry = null;
    pruneLog();
    renderLog();
    scheduleLogExpiry();
  }, Math.max(0, logEntries[0].at + LOG_AGE_MS - Date.now()));
}

function logLine(text) {
  pruneLog();
  logEntries.push({ at: Date.now(), text });
  if (logEntries.length > LOG_LIMIT) logEntries.shift();
  scheduleLogExpiry();
  renderLog();
}

function setRoute(next) {
  route = next;
  renderLog();
}

function renderMenu() {
  $(".menu-sessions").hidden = state.status !== "connected";
  $(".menu-disconnect").hidden = state.status === "ended" || state.status === "unpaired";
}

function setMenu(open) {
  $(".menu").hidden = !open;
  $(".menu-button").setAttribute("aria-expanded", String(open));
}

$(".menu-button").addEventListener("click", e => {
  e.stopPropagation();
  const opening = $(".menu").hidden;
  setMenu(opening);
  // A phone often wakes the page before its network is back, so look again when asked.
  if (opening) checkForUpdate();
});
document.addEventListener("click", e => {
  if (!$(".menu").hidden && !e.target.closest(".menu")) setMenu(false);
});
$(".menu-sessions").addEventListener("click", () => {
  setMenu(false);
  if (state.openId) closeSession();
  else showScreen("list");
});
/** The log, over the page, scrolled to its newest line. */
function showDetails() {
  setMenu(false);
  $(".diagnostics").showModal();
  const log = $(".diagnostics-log");
  log.scrollTop = log.scrollHeight;
}

$(".menu-details").addEventListener("click", showDetails);
$(".trouble-details").addEventListener("click", showDetails);
$(".diagnostics-close").addEventListener("click", () => $(".diagnostics").close());
// A tap on the backdrop lands on the dialog itself, outside its content.
$(".diagnostics").addEventListener("click", e => { if (e.target === e.currentTarget) e.currentTarget.close(); });

$(".menu-disconnect").addEventListener("click", () => {
  setMenu(false);
  connection.disconnect();
});

/** How long the disconnected page stays before it closes itself. */
const CLOSE_AFTER_S = 5;

/** Counts down, then closes the page; a browser that won't let it says so instead. */
function closeSoon() {
  const note = $(".left-closing");
  let left = CLOSE_AFTER_S;
  const tick = () => {
    if (left > 0) {
      note.textContent = `This page will close in ${left} second${left === 1 ? "" : "s"}.`;
      left -= 1;
      setTimeout(tick, 1000);
      return;
    }
    window.close();
    // Still here: the browser keeps pages it didn't open from a script.
    setTimeout(() => { note.textContent = "You can close this page now."; }, 500);
  };
  tick();
}

$(".diagnostics-copy").addEventListener("click", () => {
  const text = [navigator.userAgent, routeLine(), ...logLines()].join("\n");
  navigator.clipboard?.writeText(text).then(() => toast("Copied"), () => toast("Couldn't copy; select the text instead"));
});

const connection = new Connection({
  onLog: logLine,
  onRoute: setRoute,
  onStatus(status) {
    const s = $(".status");
    s.textContent = STATUS_TEXT[status];
    s.dataset.status = status;
    state.status = status;
    imagesStatus(status);
    screenLock.status(status);
    // Off the link, nothing from the app stays; what was typed waits for a reconnect, not an end.
    if (status !== "connected") wipe({ keepDraft: ["reconnecting", "connecting", "locked", "enrolling"].includes(status) });
    renderMenu();
    renderLog();
    if (status === "unpaired") showScreen("unpaired");
    if (status === "locked") showScreen("locked");
    if (status === "enrolling") showScreen("enrol");
    if (status === "confirming") {
      const code = connection.confirmCode;
      $(".confirm-code").textContent = code ? `${code.slice(0, 3)} ${code.slice(3)}` : "…";
      showScreen("confirm");
    }
    if (status === "connected" || status === "ended") $(".trouble").hidden = true;
    if (status === "reconnecting" || status === "connecting") showWaiting();
    if (status === "connected") {
      if (state.openId) {
        // Fetched afresh, as nothing was kept; the first list says whether it's still there.
        state.reopening = true;
        openSession(state.openId);
      } else {
        $(".session-list").replaceChildren(el("p", "loading", "Loading…"));
        showScreen("list");
      }
    }
  },
  onMessage,
  onTrouble(cause, pausedUntilMs) {
    $(".trouble-text").textContent = relayPausedText(pausedUntilMs) ?? TROUBLE[cause] ?? TROUBLE.default;
    $(".trouble").hidden = false;
  },
  onEnded(reason) {
    closeViewer();
    state.openId = null;
    wipe();
    if (reason === "left") {
      showScreen("left");
      closeSoon();
      return;
    }
    if (reason === "outdated") {
      // The welcome's version check has already said why.
      showScreen("outdated");
      return;
    }
    $(".ended-text").textContent = ENDED_TEXT[reason] ?? ENDED_TEXT.disconnected;
    showScreen("ended");
  },
});

let savedWake = null;
try { savedWake = localStorage.getItem(WAKE_KEY); } catch { /* private mode */ }
if (savedWake === "1" && "wakeLock" in navigator) setKeepAwake(true);

let savedBuzz = null;
try { savedBuzz = localStorage.getItem(BUZZ_KEY); } catch { /* private mode */ }
setBuzz(savedBuzz !== "0", false);

let savedSize = null;
try { savedSize = Number(localStorage.getItem(SIZE_KEY)); } catch { /* private mode */ }
setTextSize(SIZES.includes(savedSize) ? savedSize : 1, false);

// ---- A newer version of this page -------------------------------------------------

/** How often to look for a newer deploy while the page is open. */
const UPDATE_CHECK_MS = 5 * 60_000;
/** Everything the page loads from its own site, fetched afresh before reloading. */
const PAGE_FILES = ["index.html", "app.js", "auth.js", "connection.js", "conversation-delta.js", "desktop-features.js", "desktop-version.js", "format.js", "images.js", "screen-lock.js", "screen-lock-ui.js", "style.css", "turn.js", "version.js", "viewer.js", "wire.js"];

/** The deployed version, read past the browser's cache; null if it can't be read. */
async function deployedVersion() {
  try {
    const res = await fetch("version.js", { cache: "no-store" });
    if (!res.ok) return null;
    return /version:\s*['"]([^'"]+)['"]/.exec(await res.text())?.[1] ?? null;
  } catch {
    return null;
  }
}

/** How soon to look again after a check that couldn't reach the site. */
const UPDATE_RETRY_MS = 30_000;
let updateRetry = null;

async function checkForUpdate() {
  const latest = await deployedVersion();
  clearTimeout(updateRetry);
  if (!latest) {
    // Offline, or the phone just woke: keep what's shown, and try again soon.
    updateRetry = setTimeout(checkForUpdate, UPDATE_RETRY_MS);
    return;
  }
  const newer = latest !== BUILD_INFO.version;
  $(".menu-update").hidden = !newer;
  if (newer) $(".menu-button").dataset.update = "1";
  else delete $(".menu-button").dataset.update;
}

$(".menu-update").addEventListener("click", async () => {
  setMenu(false);
  $(".menu-update").disabled = true;
  // GitHub Pages lets browsers keep files for a while: refresh them, or the reload is the old page.
  await Promise.all(PAGE_FILES.map(f => fetch(f, { cache: "reload" }).catch(() => {})));
  location.reload();
});
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkForUpdate(); });
// Back online, or restored by the browser without a reload.
window.addEventListener("online", checkForUpdate);
window.addEventListener("pageshow", e => {
  if (!e.persisted) return;
  // Restored from the back/forward cache: still nothing from the app unless connected.
  if (state.status === "ended") wipe();
  checkForUpdate();
});
setInterval(checkForUpdate, UPDATE_CHECK_MS);
checkForUpdate();

$(".version").textContent = [BUILD_INFO.version, BUILD_INFO.date, `for claude-multiplex ${MIN_DESKTOP_VERSION}+`].filter(Boolean).join(" · ");
setupImages({ send: m => connection.send(m), promptBlock, submitPrompt, imageChoices: () => state.imageChoices });
const screenLock = setupScreenLock({ connection, log: logLine });
connection.start();
