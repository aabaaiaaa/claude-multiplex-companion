import { test, expect } from "@playwright/test";
import { cspViolations, deskId, deskReceived, openDesk, phoneLink, recordPeerConnections, routePeerjs, TEST_CODE, TEST_SERVER, turnParams, watchCsp } from "./helpers.js";

test.beforeEach(async ({ context }) => {
  await routePeerjs(context);
  await watchCsp(context);
});
test.afterEach(async ({ context }) => { expect(await cspViolations(context)).toEqual([]); });

/** Every character a link could mangle: the separators, `%`, `+`, a space and non-ASCII. */
const PASSWORD = "a&b#c=d%e+f g✓";
const TURN = {
  urls: ["turn:turn.example.com:443?transport=udp", "turns:turn.example.com:443?transport=tcp"],
  username: "abcdefgh",
  credential: PASSWORD,
};
const STUN = ["stun:stun.example.com:3478"];

/** Runs `fn(arg)` in the page, where `window.m` is turn.js. */
const withTurn = (page, fn, arg) => page.evaluate(fn, arg);

test.describe("turn.js", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/index.html");
    await page.evaluate(async () => { window.m = await import("/turn.js"); });
  });

  test("reads the link's TURN relay, with a password that survives the link byte for byte", async ({ page }) => {
    const query = turnParams(TURN).slice(1);
    const turn = await withTurn(page, q => m.readTurn(new URLSearchParams(q)), query);
    expect(turn).toEqual(TURN);
    expect(turn.credential).toBe(PASSWORD);
    // Through the pairing a whole link gives, too.
    const hash = phoneLink("desk-x", TEST_CODE, { stun: STUN, turn: TURN }).replace(/^[^#]*/, "");
    const pairing = await page.evaluate(async h => (await import("/connection.js")).readPairing(h), hash);
    expect(pairing).toMatchObject({ server: TEST_SERVER, stun: STUN, turn: TURN, turnPausedUntilMs: null });
  });

  test("takes only turn: and turns: URLs, and needs a username and a password", async ({ page }) => {
    const read = q => withTurn(page, q => m.readTurn(new URLSearchParams(q)), q);
    const both = "&tu=user&tp=pass";
    expect(await read(`turn=${encodeURIComponent("stun:stun.example.com")}&turn=${encodeURIComponent("https://turn.example.com/")}&turn=turn%3Aturn.example.com%3A80${both}`))
      .toEqual({ urls: ["turn:turn.example.com:80"], username: "user", credential: "pass" });
    expect(await read(`turn=${encodeURIComponent("stun:stun.example.com")}${both}`)).toBeNull();
    expect(await read(`turn=turn%3Aturn.example.com&tu=user`)).toBeNull();
    expect(await read(`turn=turn%3Aturn.example.com&tu=&tp=pass`)).toBeNull();
    expect(await read(`turn=turn%3Aturn.example.com&tu=user&tp=`)).toBeNull();
    expect(await read("")).toBeNull();
  });

  test("offers the relay only once a pause has passed", async ({ page }) => {
    const servers = (turn, pausedUntilMs, now) => withTurn(page, a => m.turnIceServers(...a), [turn, pausedUntilMs, now]);
    const relay = [{ urls: TURN.urls, username: TURN.username, credential: TURN.credential }];
    expect(await servers(null, null, 1000)).toEqual([]);
    expect(await servers(null, 2000, 3000)).toEqual([]);
    expect(await servers(TURN, null, 1000)).toEqual(relay);
    // Paused: none until the moment it lapses, with no message needed.
    expect(await servers(TURN, 2000, 1999)).toEqual([]);
    expect(await servers(TURN, 2000, 2000)).toEqual(relay);
    expect(await servers(TURN, 2000, 2001)).toEqual(relay);
  });

  test("a turn message forgets, replaces or pauses the relay, keeping the rest of the pairing", async ({ page }) => {
    const apply = (pairing, msg) => withTurn(page, a => m.applyTurnMessage(...a), [pairing, msg]);
    const pairing = { peer: "desk-x", server: TEST_SERVER, stun: STUN, deviceKey: "k", turn: TURN, turnPausedUntilMs: 5000 };
    const rest = { peer: "desk-x", server: TEST_SERVER, stun: STUN, deviceKey: "k" };
    expect(await apply(pairing, { v: 1, type: "turn", turn: null })).toEqual({ ...rest, turn: null, turnPausedUntilMs: null });
    const next = { urls: ["turn:turn.example.com:80"], username: "other", credential: "fresh" };
    expect(await apply(pairing, { v: 1, type: "turn", turn: next })).toEqual({ ...rest, turn: next, turnPausedUntilMs: null });
    // Paused, the credentials stay, so the relay comes back on its own.
    expect(await apply({ ...pairing, turnPausedUntilMs: null }, { v: 1, type: "turn", turn: TURN, pausedUntilMs: 9000 }))
      .toEqual({ ...rest, turn: TURN, turnPausedUntilMs: 9000 });
    // Anything else leaves it as it was.
    expect(await apply(pairing, { v: 1, type: "turn" })).toEqual(pairing);
    expect(await apply(pairing, { v: 1, type: "turn", turn: { urls: ["stun:stun.example.com"], username: "u", credential: "p" } })).toEqual(pairing);
  });

  test("logs the relay by count and the username's first 4 characters, never the password", async ({ page }) => {
    const text = await withTurn(page, t => m.turnLogText(t), TURN);
    expect(text).toBe("TURN: 2 servers, user abcd…");
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("abcde");
    expect(text).not.toContain("?");
    expect(await withTurn(page, () => m.turnLogText(null))).toBe("TURN: none");
  });

  test("keeps the password, the whole username and a URL's query out of any log line", async ({ page }) => {
    const line = `PeerJS: error with {"urls":"${TURN.urls[0]}","username":"abcdefgh","credential":"${PASSWORD}"} ${encodeURIComponent(PASSWORD)}`;
    const scrubbed = await withTurn(page, a => m.scrubTurn(...a), [line, TURN]);
    expect(scrubbed).not.toContain(PASSWORD);
    expect(scrubbed).not.toContain(encodeURIComponent(PASSWORD));
    expect(scrubbed).not.toContain("abcdefgh");
    expect(scrubbed).not.toContain("transport=");
    expect(scrubbed).toContain("turn:turn.example.com:443?…");
    expect(await withTurn(page, a => m.scrubTurn(...a), ["Pairing server: connected", null])).toBe("Pairing server: connected");
  });

  test("explains ICE candidate errors by the guide's meanings, without a URL's query", async ({ page }) => {
    const say = e => withTurn(page, e => m.iceCandidateErrorText(e), e);
    expect(await say({ errorCode: 701, errorText: "TURN allocate request timed out", url: "turn:turn.example.com:443?transport=udp" }))
      .toBe("ICE candidate error 701: UDP 443 blocked; use port 80 or TCP/TLS (turn:turn.example.com:443?…)");
    expect(await say({ errorCode: 701, errorText: "TURN host lookup received error.", url: "turn:turn.example.com:80?transport=tcp" }))
      .toBe("ICE candidate error 701: Local DNS can't resolve the relay hostname (turn:turn.example.com:80?…)");
    expect(await say({ errorCode: 701, errorText: "STUN host lookup received error.", url: "stun:stun.example.com:3478" }))
      .toBe("ICE candidate error 701: Local DNS can't resolve the relay hostname (stun:stun.example.com:3478)");
    expect(await say({ errorCode: 701, errorText: "Address not associated with the desired network interface.", url: "stun:stun.example.com:3478" }))
      .toBe("ICE candidate error 701: Chrome tried a VPN or virtual adapter; harmless (stun:stun.example.com:3478)");
    expect(await say({ errorCode: 701, errorText: "STUN binding request timed out.", url: "stun:stun.example.com:3478" }))
      .toBe("ICE candidate error 701: Leftover gathering on unused interfaces; harmless once connected (stun:stun.example.com:3478)");
    // Not in the table: the browser's own words.
    expect(await say({ errorCode: 401, errorText: "Unauthorized", url: "turns:turn.example.com:443?transport=tcp" }))
      .toBe("ICE candidate error 401: Unauthorized (turns:turn.example.com:443?…)");
  });

  test("says when a paused relay comes back, as a day and month", async ({ page }) => {
    const result = await withTurn(page, () => ({
      december: m.relayPausedText(new Date(2026, 11, 1).getTime()),
      september: m.relayPausedText(new Date(2027, 8, 1).getTime()),
      none: m.relayPausedText(null),
    }));
    expect(result.december).toBe("The relay allowance for this month is used. It's back on 1 Dec. Until then this phone connects only where it can reach the computer directly.");
    expect(result.september).toContain("It's back on 1 Sep.");
    expect(result.none).toBeNull();
  });
});

/** The ICE settings the page made its newest connection with. Not the browser's
 *  `getConfiguration()`, which reads a non-ASCII password back as its UTF-8 bytes. */
const iceConfig = phone => phone.evaluate(() => {
  const { iceServers, iceTransportPolicy } = window.pcConfigs.at(-1);
  return { iceServers: iceServers.map(s => ({ ...s, urls: [].concat(s.urls) })), iceTransportPolicy };
});
const saved = phone => phone.evaluate(() => JSON.parse(localStorage.getItem("cmx-companion-pairing")));
const logText = async phone => {
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-details").click();
  const text = await phone.locator(".diagnostics-log").textContent();
  await phone.locator(".diagnostics-close").click();
  return text;
};
const RELAY = { urls: TURN.urls, username: TURN.username, credential: TURN.credential };

test("uses the link's TURN relay, keeps it for reconnects, and never logs its password", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await context.newPage();
  await phone.goto(phoneLink(id, TEST_CODE, { stun: STUN, turn: TURN }));
  await expect(phone.locator(".status")).toHaveText("Connected");
  expect(await iceConfig(phone)).toEqual({ iceServers: [{ urls: STUN }, RELAY], iceTransportPolicy: "all" });
  expect(await saved(phone)).toMatchObject({ turn: TURN, turnPausedUntilMs: null });

  // Reopened without the link: the same relay, from the saved pairing.
  await phone.goto("/index.html");
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect.poll(() => desk.evaluate(() => window.desk.connections)).toBe(2);
  expect(await iceConfig(phone)).toEqual({ iceServers: [{ urls: STUN }, RELAY], iceTransportPolicy: "all" });

  // A relay that can't be reached is logged with what it means.
  await phone.evaluate(url => window.pcs.at(-1).dispatchEvent(new RTCPeerConnectionIceErrorEvent("icecandidateerror",
    { errorCode: 701, errorText: "TURN allocate request timed out", url, address: "0.0.0.0", port: 0 })), TURN.urls[0]);
  const log = await logText(phone);
  expect(log).toContain("Connecting via the pairing server, 1 STUN servers, TURN: 2 servers, user abcd…");
  expect(log).toContain("ICE candidate error 701: UDP 443 blocked; use port 80 or TCP/TLS (turn:turn.example.com:443?…)");
  expect(log).not.toContain(PASSWORD);
  expect(log).not.toContain(encodeURIComponent(PASSWORD));
  expect(log).not.toContain("abcdefgh");
  expect(log).not.toContain("transport=");
});

test("follows the app's turn messages: a pause skips the relay until it lapses, and null forgets it", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await context.newPage();
  await phone.goto(phoneLink(id, TEST_CODE, { stun: STUN, turn: TURN }));
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect.poll(async () => (await deskReceived(desk)).find(m => m.type === "hello")?.features).toContain("turn");
  const reconnect = async n => {
    await desk.evaluate(() => window.desk.closeConnection());
    await expect.poll(() => desk.evaluate(() => window.desk.connections), { timeout: 30_000 }).toBe(n);
    await expect(phone.locator(".status")).toHaveText("Connected");
  };

  // New credentials replace the stored ones.
  const next = { urls: ["turn:turn.example.com:80?transport=udp"], username: "wxyz1234", credential: "fresh&new" };
  await desk.evaluate(turn => window.desk.send({ type: "turn", turn }), next);
  await expect.poll(async () => (await saved(phone)).turn).toEqual(next);

  // Paused: the credentials stay, but the next connection doesn't offer the relay.
  const pausedUntilMs = await phone.evaluate(() => Date.now() + 8000);
  await desk.evaluate(([turn, pausedUntilMs]) => window.desk.send({ type: "turn", turn, pausedUntilMs }), [TURN, pausedUntilMs]);
  await expect.poll(async () => (await saved(phone)).turnPausedUntilMs).toBe(pausedUntilMs);
  expect((await saved(phone)).turn).toEqual(TURN);
  await reconnect(2);
  expect(await iceConfig(phone)).toEqual({ iceServers: [{ urls: STUN }], iceTransportPolicy: "all" });
  expect(await logText(phone)).toContain("TURN: 2 servers, user abcd…, paused until");

  // Once the pause has passed, the relay is back without another message.
  await phone.waitForTimeout(Math.max(0, pausedUntilMs - await phone.evaluate(() => Date.now())) + 100);
  await reconnect(3);
  expect(await iceConfig(phone)).toEqual({ iceServers: [{ urls: STUN }, RELAY], iceTransportPolicy: "all" });

  // Removed in the app: forgotten.
  await desk.evaluate(() => window.desk.send({ type: "turn", turn: null }));
  await expect.poll(async () => (await saved(phone)).turn).toBeNull();
  await reconnect(4);
  expect(await iceConfig(phone)).toEqual({ iceServers: [{ urls: STUN }], iceTransportPolicy: "all" });
  expect(await logText(phone)).not.toContain("fresh&new");
});

test("says the relay allowance is used when a connection stalls while the relay is paused", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  await openDesk(context, id, { stall: true });
  const phone = await context.newPage();
  await phone.goto("/index.html");
  // A pairing paused until the start of next month, as the app's turn message leaves it.
  const until = await phone.evaluate(([peer, server, stun, turn]) => {
    const now = new Date();
    const until = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    localStorage.setItem("cmx-companion-pairing", JSON.stringify({ peer, server, stun, deviceKey: "k", turn, turnPausedUntilMs: until.getTime() }));
    return { day: until.getDate(), month: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][until.getMonth()] };
  }, [id, TEST_SERVER, STUN, TURN]);
  await phone.goto("/index.html");
  await expect(phone.locator(".trouble")).toBeVisible({ timeout: 30_000 });
  await expect(phone.locator(".trouble-text")).toHaveText(
    `The relay allowance for this month is used. It's back on ${until.day} ${until.month}. Until then this phone connects only where it can reach the computer directly.`);
  expect(await iceConfig(phone)).toEqual({ iceServers: [{ urls: STUN }], iceTransportPolicy: "all" });
});
