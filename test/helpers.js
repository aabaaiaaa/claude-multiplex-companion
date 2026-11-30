import path from "node:path";

const PEERJS = path.resolve("node_modules/peerjs/dist/peerjs.min.js");

export const PEERJS_URL = /unpkg\.com\/peerjs@1\.5\.5\/dist\/peerjs\.min\.js/;

/** Serve the pinned PeerJS build locally, so tests need no internet; with the CORS header unpkg
 *  sends, which the page's integrity check needs. */
export async function routePeerjs(context) {
  await context.route(PEERJS_URL, route => route.fulfill({
    path: PEERJS, contentType: "application/javascript", headers: { "Access-Control-Allow-Origin": "*" },
  }));
}

let counter = 0;
export const deskId = () => `desk-${Date.now()}-${++counter}`;

/** The QR code's secret for a test desk, base64url like a real one; the same for every test. */
export const TEST_CODE = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";

/** The test PeerJS server's URL, as the app's link names it; `phoneLink` encodes it. */
export const TEST_SERVER = "http://localhost:9123/";

/** The link a desk's QR code would hold: the pairing server, any `stun` relay servers and any
 *  `turn` relay (`{ urls, username, credential }`), then the code. */
export const phoneLink = (id, code = TEST_CODE, { server = TEST_SERVER, stun = [], turn = null } = {}) =>
  `/index.html#peer=${id}&server=${encodeURIComponent(server)}${stun.map(s => `&stun=${encodeURIComponent(s)}`).join("")}${turnParams(turn)}&k=${code}`;

/** A TURN relay as the app's link names it: a `turn` for each URL, then `tu` and `tp`. */
export const turnParams = turn => (turn
  ? `${turn.urls.map(u => `&turn=${encodeURIComponent(u)}`).join("")}&tu=${encodeURIComponent(turn.username)}&tp=${encodeURIComponent(turn.credential)}`
  : "");

/** Keeps each page's RTCPeerConnections, and the settings the page made each with (`pcConfigs`),
 *  so a test can read them or put one in the state a lost network leaves. */
export async function recordPeerConnections(context) {
  await context.addInitScript(() => {
    const Real = window.RTCPeerConnection;
    window.pcs = [];
    window.pcConfigs = [];
    window.RTCPeerConnection = class extends Real {
      constructor(...args) { super(...args); window.pcs.push(this); window.pcConfigs.push(structuredClone(args[0] ?? {})); }
    };
  });
}

export async function openDesk(context, id, { stall = false } = {}) {
  const page = await context.newPage();
  await page.goto(`/test/fake-desktop.html?id=${id}&code=${TEST_CODE}${stall ? "&stall=1" : ""}`);
  await page.waitForFunction(() => window.deskReady === true);
  return page;
}

export async function openPhone(context, id, code) {
  const page = await context.newPage();
  await page.goto(phoneLink(id, code));
  return page;
}

export const deskReceived = desk => desk.evaluate(() => window.desk.received);

/** Records every Content Security Policy violation on the context's pages, for `cspViolations`. */
export async function watchCsp(context) {
  await context.addInitScript(() => {
    window.cspViolations = [];
    document.addEventListener("securitypolicyviolation", e => {
      window.cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

/** The CSP violations on the context's open pages so far. */
export async function cspViolations(context) {
  const all = [];
  for (const page of context.pages()) {
    if (page.isClosed()) continue;
    all.push(...await page.evaluate(() => window.cspViolations ?? []).catch(() => []));
  }
  return all;
}
