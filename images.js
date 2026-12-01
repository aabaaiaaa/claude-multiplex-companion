// Opening an image Claude names: asks the app for it, takes it in pieces, and shows it in the viewer.

import { formatMB } from "./format.js";
import {
  closeViewer, onViewerClose, openViewer, viewerAction, viewerChoices, viewerError, viewerNotice, viewerProgress, viewerReplace,
  viewerShow,
} from "./viewer.js";

const LOAD_FAILED = "Couldn't load the image.";
/** A request that hears nothing for this long is given up. */
const STALL_MS = 20_000;
/** The most `choices` the page lists, and the longest path it takes in one (Windows' longest). */
const MAX_CHOICES = 20;
const MAX_CHOICE_CHARS = 32_767;

/** What the page gives this module: `send(m)` (false when not connected), `promptBlock()` (why
 *  the open session can't take a prompt now, or ""), `submitPrompt(text)` and `imageChoices()`
 *  (whether the app said `imageChoices`). */
let page = { send: () => false, promptBlock: () => "", submitPrompt: () => false, imageChoices: () => false };

/** The request in flight: { id, sessionId, turn, ref, choice, full, original, mime, size, parts, got, bytes },
 *  `parts` set once the app's `image` reply says how many pieces; null when none is. `choice`: the
 *  path picked from an ambiguous name's `choices`; `full`: asked for the original of the reduced
 *  image on screen; `original`: what the reply says it is. */
let current = null;
/** The error shown with an ask button, or the paths to pick from, kept so what's shown follows
 *  the session's state and the app's features. */
let asking = null;
/** Gives up the request in flight once it has heard nothing for `STALL_MS`. */
let stallTimer = null;

export function setupImages(deps) {
  page = deps;
}

/** The last part of a path, after the last `\` or `/`. */
export const lastPart = ref => ref.slice(Math.max(ref.lastIndexOf("\\"), ref.lastIndexOf("/")) + 1) || ref;

/** A drive-letter (`C:\`, `C:/`) or rooted (`\`, `/`) path. */
const isFullPath = ref => /^[A-Za-z]:[\\/]/.test(ref) || /^[\\/]/.test(ref);

const requestOf = c => ({
  sessionId: c.sessionId, turn: c.turn, ref: c.ref, ...(c.choice !== undefined && { choice: c.choice }), ...(c.full && { full: true }),
});

/** The paths an `ambiguous` answer lists to pick from, or null unless it's 2 to MAX_CHOICES
 *  non-empty strings of at most MAX_CHOICE_CHARS. */
function choicesOf(m) {
  const list = m.choices;
  if (!Array.isArray(list) || list.length < 2 || list.length > MAX_CHOICES) return null;
  return list.every(p => typeof p === "string" && p !== "" && p.length <= MAX_CHOICE_CHARS) ? list : null;
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `img-${[...bytes].map(b => b.toString(16).padStart(2, "0")).join("")}`;
}

function stopStallTimer() {
  clearTimeout(stallTimer);
  stallTimer = null;
}

/** (Re)starts the wait for the next message for the request in flight. */
function armStallTimer() {
  stopStallTimer();
  const id = current.id;
  stallTimer = setTimeout(() => {
    stallTimer = null;
    if (current?.id !== id) return;
    const request = requestOf(current);
    cancelCurrent();
    failed(request);
  }, STALL_MS);
}

/** Stops the one in flight; the app sends nothing more for it, and anything late is ignored. */
function cancelCurrent() {
  stopStallTimer();
  if (!current) return;
  page.send({ type: "cancelImage", id: current.id });
  current = null;
}

/** Shows the loading error with a button that asks again; a failed full fetch leaves the
 *  reduced image on screen. */
function failed(request) {
  stopStallTimer();
  current = null;
  asking = null;
  if (request.full) viewerNotice(LOAD_FAILED, { label: "Try again", onPress: () => requestFull(request) });
  else viewerError(LOAD_FAILED, { label: "Try again", onPress: () => requestImage(request) });
}

/** Ends the request in flight with the loading error and no button, as when the app refuses;
 *  with `keepReduced`, a full fetch gives its Try again instead and the reduced image stays. */
function endCurrent(keepReduced = false) {
  if (!current) return;
  const request = requestOf(current);
  cancelCurrent();
  asking = null;
  if (keepReduced && request.full) failed(request);
  else viewerError(LOAD_FAILED);
}

/** Asks the app for the image `ref` named in turn `turn`, or for the file `choice` of those it
 *  matches, and opens the viewer for it. */
export function requestImage({ sessionId, turn, ref, choice }) {
  cancelCurrent();
  asking = null;
  const request = requestOf({ sessionId, turn, ref, choice });
  const id = newId();
  current = { id, ...request, parts: null };
  // A picked file is titled by its path: every choice has the same name.
  openViewer(choice ?? lastPart(ref));
  if (!page.send({ type: "openImage", id, ...request })) failed(request);
  else armStallTimer();
}

/** Asks for the original of the reduced image on screen, which stays until it has all arrived. */
function requestFull({ sessionId, turn, ref, choice }) {
  cancelCurrent();
  asking = null;
  const request = requestOf({ sessionId, turn, ref, choice, full: true });
  const id = newId();
  current = { id, ...request, parts: null };
  viewerNotice("Loading…");
  if (!page.send({ type: "openImage", id, ...request })) failed(request);
  else armStallTimer();
}

/** Whether the paths to pick from are on screen, rather than the ask button. */
const listing = () => Boolean(asking?.choices && page.imageChoices());

function showAsk() {
  if (listing()) {
    const { ref, request, choices } = asking;
    viewerChoices(`Claude gave only \`${ref}\`. Which one?`,
      choices.map(choice => ({ label: choice, onPress: () => requestImage({ ...request, choice }) })));
    return;
  }
  const reason = page.promptBlock();
  const ask = asking;
  viewerError(ask.text, {
    label: "Ask Claude for the full path",
    disabledReason: reason || undefined,
    onPress() {
      asking = null;
      closeViewer();
      page.submitPrompt(`What's the full path of \`${ask.ref}\`? Reply with just the full path, in backticks.`);
    },
  });
}

/** `choices`: the paths an `ambiguous` answer lists, or null. */
function showError(request, error, choices) {
  const { ref } = request;
  if (request.full) {
    failed(request);
    return;
  }
  if (error !== "not-found" && error !== "ambiguous") {
    viewerError(LOAD_FAILED);
    return;
  }
  if (isFullPath(ref)) {
    viewerError(`\`${ref}\` isn't there any more.`);
    return;
  }
  asking = error === "ambiguous"
    ? { ref, text: `Found more than one \`${ref}\`.`, request, choices }
    : { ref, text: `Couldn't find \`${ref}\`.` };
  showAsk();
}

/** A piece's bytes, as PeerJS hands them over: an ArrayBuffer or a typed array. */
function pieceBytes(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** Takes an `image`, `imagePiece` or `imageDone` message; one for another request is ignored. */
export function takeImageMessage(m) {
  if (!current || m.id !== current.id) return;
  const request = requestOf(current);
  if (m.type === "image") {
    if (current.parts) return;
    if (m.error) {
      stopStallTimer();
      current = null;
      showError(request, m.error, choicesOf(m));
      return;
    }
    if (!Number.isInteger(m.pieces) || m.pieces < 0) { failed(request); return; }
    current.mime = typeof m.mime === "string" ? m.mime : "";
    current.size = Number.isFinite(m.size) && m.size > 0 ? m.size : 0;
    const o = m.original;
    if (!current.full && m.mime === "image/webp" && o && Number.isFinite(o.size) && o.size > 0) current.original = o;
    current.parts = new Array(m.pieces);
    current.got = 0;
    current.bytes = 0;
    armStallTimer();
    viewerProgress(0);
  } else if (m.type === "imagePiece") {
    if (!current.parts || !Number.isInteger(m.index) || m.index < 0 || m.index >= current.parts.length) return;
    const bytes = pieceBytes(m.data);
    if (!bytes || current.parts[m.index]) return;
    current.parts[m.index] = bytes;
    current.got += 1;
    current.bytes += bytes.byteLength;
    armStallTimer();
    viewerProgress(current.size ? current.bytes / current.size : current.got / current.parts.length);
  } else if (m.type === "imageDone") {
    const whole = current.parts && current.got === current.parts.length
      && (!current.size || current.bytes === current.size);
    if (!whole) { failed(request); return; }
    const blob = new Blob(current.parts, { type: current.mime });
    const { original, full } = current;
    stopStallTimer();
    current = null;
    if (full) {
      viewerReplace(blob, () => failed(request));
      return;
    }
    viewerShow(blob, () => failed(request));
    if (original) viewerAction(`Full size, ${formatMB(original.size)}`, () => requestFull(request));
  }
}

/** The connection's status: one that isn't connected closes the viewer and forgets the request,
 *  so nothing from the app stays on screen and pieces arriving late are ignored. */
export function imagesStatus(status) {
  if (status === "connected") return;
  stopStallTimer();
  current = null;
  asking = null;
  closeViewer();
}

/** The app's list of what it lets this phone do: without images, the one in flight won't come;
 *  without imageChoices, paths on screen to pick from give way to the ask button. */
export function imagesFeatures(features) {
  if (!(Array.isArray(features) && features.includes("images"))) endCurrent();
  if (asking?.choices && !listing()) showAsk();
}

/** The app sent an `error`, as for a session it doesn't know: the one in flight won't come. */
export function imagesAppError() {
  endCurrent(true);
}

/** The composer changed: an ask button shown follows whether the session can take a prompt. A
 *  list of paths stays as it is, keeping where it's scrolled to. */
export function imagesComposerChanged() {
  if (asking && !listing()) showAsk();
}

onViewerClose(() => {
  asking = null;
  cancelCurrent();
});
