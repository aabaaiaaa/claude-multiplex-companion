// The TURN relay the app gives this phone: read from the pairing link, kept current by the app's
// `turn` message, paused while the month's relay allowance is used, and kept out of every log.

/** A relay URL the browser takes: `turn:` or `turns:`, a host, and at most a transport. */
const TURN_URL = /^turns?:[^\s?/]+(\?transport=(udp|tcp))?$/i;

/** A relay this page will use, `{ urls, username, credential }`, with only its usable URLs; null
 *  when there are none, or no username or password. */
export function validTurn(value) {
  if (!value || typeof value !== "object") return null;
  const urls = (Array.isArray(value.urls) ? value.urls : []).filter(u => typeof u === "string" && TURN_URL.test(u));
  const { username, credential } = value;
  if (!urls.length || typeof username !== "string" || !username || typeof credential !== "string" || !credential) return null;
  return { urls, username, credential };
}

/** The relay the link's `turn=…&tu=…&tp=…` names, else null. */
export const readTurn = params => validTurn({ urls: params.getAll("turn"), username: params.get("tu"), credential: params.get("tp") });

/** When a paused relay comes back, while it's still paused; else null. */
export const turnPausedUntil = (turn, pausedUntilMs, now) =>
  (turn && Number.isFinite(pausedUntilMs) && now < pausedUntilMs ? pausedUntilMs : null);

/** The relay as WebRTC takes it; none without one, or until its pause has passed. */
export function turnIceServers(turn, pausedUntilMs, now) {
  if (!turn || turnPausedUntil(turn, pausedUntilMs, now) !== null) return [];
  return [{ urls: [...turn.urls], username: turn.username, credential: turn.credential }];
}

/** The pairing after the app's `turn` message. A pause keeps the credentials, so a phone that can
 *  only connect through the relay still has them when it comes back. */
export function applyTurnMessage(pairing, m) {
  if (m.turn === null) return { ...pairing, turn: null, turnPausedUntilMs: null };
  const turn = validTurn(m.turn);
  if (!turn) return pairing;
  return { ...pairing, turn, turnPausedUntilMs: Number.isFinite(m.pausedUntilMs) ? m.pausedUntilMs : null };
}

const shortName = name => `${[...name].slice(0, 4).join("")}…`;

/** The relay for Connection details: how many servers and the username's first 4 characters. */
export const turnLogText = turn => (turn ? `TURN: ${turn.urls.length} servers, user ${shortName(turn.username)}` : "TURN: none");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "1 Dec", in this phone's time. Spelled out, as some locales shorten months differently. */
export function dayMonth(ms) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** The hint after a stalled attempt while the relay is paused; null when it isn't. */
export const relayPausedText = pausedUntilMs => (pausedUntilMs == null ? null
  : `The relay allowance for this month is used. It's back on ${dayMonth(pausedUntilMs)}. Until then this phone connects only where it can reach the computer directly.`);

/** A URL's query can carry secrets, so it's never logged. */
const hideQuery = url => url.replace(/\?.*$/, "?…");

/** What an ICE candidate error usually means, by the browser's words. */
function iceErrorMeaning(text, url) {
  if (/allocate request timed out/i.test(text)) {
    const udp443 = /^turn:[^?]*:443(\?|$)/i.test(url) && !/transport=tcp/i.test(url);
    return udp443 ? "UDP 443 blocked; use port 80 or TCP/TLS" : "The relay didn't answer";
  }
  if (/host lookup received error/i.test(text)) return "Local DNS can't resolve the relay hostname";
  if (/not associated with the desired network interface/i.test(text)) return "Chrome tried a VPN or virtual adapter; harmless";
  if (/binding request timed out/i.test(text)) return "Leftover gathering on unused interfaces; harmless once connected";
  return null;
}

/** An `icecandidateerror` for Connection details: its code, what it means and the server, never
 *  the server's query or this phone's address. */
export function iceCandidateErrorText(e) {
  const text = typeof e.errorText === "string" ? e.errorText : "";
  const url = typeof e.url === "string" ? e.url : "";
  const meaning = iceErrorMeaning(text, url) ?? (text || "no reason given");
  return `ICE candidate error ${e.errorCode ?? "?"}: ${meaning}${url ? ` (${hideQuery(url)})` : ""}`;
}

/** A log line without the relay's password, its whole username, or a relay URL's query, in case
 *  anything (PeerJS, a browser error) echoes them. */
export function scrubTurn(text, turn) {
  let out = String(text);
  if (turn) {
    for (const secret of new Set([turn.credential, encodeURIComponent(turn.credential)])) out = out.split(secret).join("…");
    // A short name is already no longer than what's shown.
    if ([...turn.username].length > 4) {
      for (const name of new Set([turn.username, encodeURIComponent(turn.username)])) out = out.split(name).join(shortName(turn.username));
    }
  }
  return out.replace(/\b(turns?:[^\s?"']*)\?[^\s"',)]*/gi, "$1?…");
}
