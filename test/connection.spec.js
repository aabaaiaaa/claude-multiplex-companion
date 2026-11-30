import { test, expect } from "@playwright/test";
import { deskId, deskReceived, openDesk, openPhone, PEERJS_URL, phoneLink, recordPeerConnections, routePeerjs, TEST_CODE, TEST_SERVER, watchCsp, cspViolations } from "./helpers.js";

test.beforeEach(async ({ context }) => {
  await routePeerjs(context);
  await watchCsp(context);
});
// The page runs under its Content Security Policy throughout, with nothing it needs refused.
test.afterEach(async ({ context }) => { expect(await cspViolations(context)).toEqual([]); });

test("connects to the desktop and says hello", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect.poll(async () => (await deskReceived(desk)).map(m => m.type)).toContain("hello");
  const hello = (await deskReceived(desk)).find(m => m.type === "hello");
  expect(hello).toMatchObject({ v: 1, type: "hello" });
  expect(typeof hello.clientId).toBe("string");
  // What it shows beyond the base protocol, so the app sends it plan cards, mixed forms and TURN updates.
  expect(hello.features).toEqual(["planCards", "mixedQuestions", "turn", "compressed", "conversationDelta", "imagePreview"]);
});

test("waits for the computer to confirm a new pairing, showing its code, then says hello", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(() => { window.desk.confirmPairing = true; });
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Confirm on computer");
  await expect(phone.locator(".screen-confirm")).toBeVisible();
  await expect(phone.locator(".confirm-code")).toHaveText("482 913");
  expect((await deskReceived(desk)).map(m => m.type), "no hello before it's confirmed").not.toContain("hello");
  await desk.evaluate(() => window.desk.confirm(true));
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect.poll(async () => (await deskReceived(desk)).map(m => m.type)).toContain("hello");
  await expect(phone.locator(".session-list li")).not.toHaveCount(0);
});

test("ends the pairing, forgetting it, when the computer says this isn't its phone", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(() => { window.desk.confirmPairing = true; });
  const phone = await openPhone(context, id);
  await expect(phone.locator(".screen-confirm")).toBeVisible();
  await desk.evaluate(() => window.desk.confirm(false));
  await expect(phone.locator(".screen-ended")).toBeVisible();
  await expect(phone.locator(".ended-text")).toContainText("The computer didn't confirm this phone");
  expect(await phone.evaluate(() => localStorage.getItem("cmx-companion-pairing"))).toBeNull();
});

test("a reconnect after the pairing was confirmed isn't asked again", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(() => { window.desk.confirmPairing = true; });
  const phone = await openPhone(context, id);
  await expect(phone.locator(".screen-confirm")).toBeVisible();
  await desk.evaluate(() => window.desk.confirm(true));
  await expect(phone.locator(".status")).toHaveText("Connected");
  await desk.evaluate(() => window.desk.closeConnection());
  await expect.poll(() => desk.evaluate(() => window.desk.connections), { timeout: 30_000 }).toBe(2);
  await expect(phone.locator(".status")).toHaveText("Connected");
  const challenges = (await deskReceived(desk)).filter(m => m.type === "hello");
  expect(challenges, "it said hello on each connection").toHaveLength(2);
});

/** Sets the phone's newest connection's ICE state, as the browser would, and says so. */
const setIce = (phone, iceState) => phone.evaluate(s => {
  const pc = window.pcs.at(-1);
  Object.defineProperty(pc, "iceConnectionState", { configurable: true, get: () => s });
  pc.dispatchEvent(new Event("iceconnectionstatechange"));
}, iceState);

test("connects afresh when the connection stays disconnected, as browsers can leave it", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await setIce(phone, "disconnected");
  await expect(phone.locator(".status")).toHaveText("Reconnecting…", { timeout: 8000 });
  await expect.poll(() => desk.evaluate(() => window.desk.connections), { timeout: 30_000 }).toBe(2);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-details").click();
  await expect(phone.locator(".diagnostics-log")).toContainText("No way back to the computer after 5s");
});

test("rides out a disconnect that recovers within a few seconds", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await setIce(phone, "disconnected");
  await phone.waitForTimeout(2000);
  await setIce(phone, "connected");
  await phone.waitForTimeout(5000);
  await expect(phone.locator(".status")).toHaveText("Connected");
  expect(await desk.evaluate(() => window.desk.connections)).toBe(1);
});

test("reconnects on its own after the connection drops", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await desk.evaluate(() => window.desk.closeConnection());
  await expect.poll(() => desk.evaluate(() => window.desk.connections), { timeout: 30_000 }).toBe(2);
  await expect(phone.locator(".status")).toHaveText("Connected");
  const hellos = (await deskReceived(desk)).filter(m => m.type === "hello");
  expect(hellos).toHaveLength(2);
  expect(hellos[1].clientId).toBe(hellos[0].clientId);
  // And then it stays connected, rather than tearing its new connection down again.
  await phone.waitForTimeout(8000);
  expect(await desk.evaluate(() => window.desk.connections)).toBe(2);
  await expect(phone.locator(".status")).toHaveText("Connected");
});

test("receives a conversation far bigger than one data-channel message", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await phone.locator(".session-list li").first().click();
  const long = "Sample text. ".repeat(4000);
  await desk.evaluate(text => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: 2,
    entries: [{ kind: "turn", index: 0, prompt: "Tell me a lot", items: [{ kind: "text", text }] }] }), long);
  await expect(phone.locator(".chat .you")).toHaveText("Tell me a lot");
  expect(await phone.locator(".chat .claude").textContent()).toBe(long);
});

test("remembers the pairing when the page is reopened without the link", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await phone.goto("/index.html");
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect.poll(() => desk.evaluate(() => window.desk.connections)).toBe(2);
});

test("keeps only the key the app gave it once paired, never the code", async ({ context }) => {
  const id = deskId();
  await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  expect(new URL(phone.url()).hash, "the code is out of the address bar").toBe("");
  const saved = await phone.evaluate(() => JSON.parse(localStorage.getItem("cmx-companion-pairing")));
  expect(saved.deviceKey).toMatch(/^[\w-]{43}$/);
  expect(saved.code).toBeUndefined();
  expect(JSON.stringify(saved)).not.toContain(TEST_CODE);
});

test("a code the app turns down ends with a request to scan a new one", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id, "B".repeat(43));
  await expect(phone.locator(".screen-ended")).toBeVisible();
  await expect(phone.locator(".ended-text")).toContainText("turned this code down");
  await expect(phone.locator(".ended-text")).toContainText("Scan a new one");
  expect((await deskReceived(desk)).some(m => m.type === "hello"), "nothing is sent past the check").toBe(false);
});

test("stops, sending nothing, when the other end can't prove it's the app", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(() => { window.desk.badProof = true; });
  const phone = await openPhone(context, id);
  await expect(phone.locator(".screen-ended")).toBeVisible();
  await expect(phone.locator(".ended-text")).toContainText("couldn't prove");
  expect((await deskReceived(desk)).map(m => m.type)).toEqual(["auth"]);
});

test("connects again when the app sends no pairing check, as for any stalled connection", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(() => { window.desk.noAuth = true; });
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Reconnecting…", { timeout: 15_000 });
  await expect(phone.locator(".screen-outdated")).toBeHidden();
  // Once the app does send it, the next attempt pairs.
  await desk.evaluate(() => { window.desk.noAuth = false; });
  await expect(phone.locator(".status")).toHaveText("Connected", { timeout: 30_000 });
});

test("proves itself as the desktop app does, by the shared test vector", async ({ page }) => {
  await page.goto("/index.html");
  const result = await page.evaluate(async () => {
    const v = (await (await fetch("/test/fixtures/messages.json")).json()).authVector;
    const { proof } = await import("/auth.js");
    return { v, phone: await proof(v.secret, "phone", v.nonce, v.appFp, v.phoneFp), app: await proof(v.secret, "app", v.nonce, v.appFp, v.phoneFp) };
  });
  expect(result.phone).toBe(result.v.phoneProof);
  expect(result.app).toBe(result.v.appProof);
});

test("ends the pairing when this phone connects again elsewhere, and stops retrying", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await desk.evaluate(() => window.desk.send({ type: "goodbye", reason: "replaced" }));
  await expect(phone.locator(".screen-ended")).toBeVisible();
  await expect(phone.locator(".ended-text")).toContainText("connected to the app again");
  await phone.waitForTimeout(3000);
  expect(await desk.evaluate(() => window.desk.connections)).toBe(1);
  await phone.goto("/index.html");
  await expect(phone.locator(".screen-unpaired")).toBeVisible();
});

test("ends the pairing when the app has gone", async ({ context }) => {
  const phone = await openPhone(context, deskId());
  await expect(phone.locator(".screen-ended")).toBeVisible({ timeout: 20_000 });
  await expect(phone.locator(".ended-text")).toContainText("scan the code");
});

test("logs each connection step in Connection details, opened over the page from the menu", async ({ context }) => {
  const id = deskId();
  await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect(phone.locator(".diagnostics")).toBeHidden();
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-details").click();
  await expect(phone.locator(".diagnostics")).toBeVisible();
  expect(await phone.locator(".diagnostics").evaluate(d => d.matches(":modal"))).toBe(true);
  const log = phone.locator(".diagnostics-log");
  await expect(log).toContainText("Pairing server: connected");
  await expect(log).toContainText("Direct connection: open");
  await expect(log).toContainText("ICE connection state: connected");
  await expect(log).toContainText("local candidate: host");
  await expect(log).toContainText("remote candidate received: host");
  await expect(phone.locator(".diagnostics-copy")).toBeVisible();
  await phone.locator(".diagnostics-close").click();
  await expect(phone.locator(".diagnostics")).toBeHidden();
});

test("stamps each line with its time, shows the route in use, and clears lines over 5 minutes old", async ({ context }) => {
  await context.clock.install();
  const id = deskId();
  await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-details").click();
  const log = phone.locator(".diagnostics-log");
  await expect(phone.locator(".diagnostics-note")).toHaveText("Lines older than 5 minutes are cleared.");
  // Both ends in this browser: a direct route, read from WebRTC once the connection is up.
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: direct");
  // Either end's address may be learned during the checks (prflx) rather than offered (host).
  await expect(log).toContainText(/Route: direct \(this phone (host|prflx)\/udp ↔ the computer (host|prflx)\/udp\)/);
  expect((await log.textContent()).split("\n")[0]).toMatch(/^\d\d:\d\d:\d\d {2}\S/);
  await expect(log).toContainText("Pairing server: connected");

  // With nothing new logged, the old lines go as they age; the route stays.
  await phone.clock.fastForward("05:01");
  await expect(log).not.toContainText("Pairing server: connected");
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: direct");
});

test("asks for a scan when it was never paired", async ({ page }) => {
  await page.goto("/index.html");
  await expect(page.locator(".screen-unpaired")).toBeVisible();
});

test("uses the pairing server and STUN servers the link names, and keeps them for reconnects", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  const desk = await openDesk(context, id);
  const stun = ["stun:stun.example.test:3478", "stun:stun2.example.test:3478"];
  const phone = await context.newPage();
  await phone.goto(phoneLink(id, TEST_CODE, { stun }));
  await expect(phone.locator(".status")).toHaveText("Connected");
  const relays = () => phone.evaluate(() => window.pcs.at(-1).getConfiguration().iceServers.flatMap(s => [].concat(s.urls)));
  expect(await relays(), "the link's, and nothing built in").toEqual(stun);
  const saved = await phone.evaluate(() => JSON.parse(localStorage.getItem("cmx-companion-pairing")));
  expect(saved).toMatchObject({ server: TEST_SERVER, stun });
  // Reopened without the link: the same servers, from the saved pairing.
  await phone.goto("/index.html");
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect.poll(() => desk.evaluate(() => window.desk.connections)).toBe(2);
  expect(await relays()).toEqual(stun);
});

test("a link without TURN gives the STUN-only settings, and says every route may be used", async ({ page }) => {
  await page.goto("/index.html");
  const stun = ["stun:stun.example.com:3478", "stuns:stun2.example.com:5349"];
  const hash = phoneLink("desk-x", TEST_CODE, { stun }).replace(/^[^#]*/, "");
  const result = await page.evaluate(async ([hash, server, stun]) => {
    const { peerOptions, readPairing } = await import("/connection.js");
    const pairing = readPairing(hash);
    return {
      pairing,
      fromLink: peerOptions(pairing.server, pairing.stun, pairing.turn, pairing.turnPausedUntilMs),
      twoArgs: peerOptions(server, stun),
    };
  }, [hash, TEST_SERVER, stun]);
  expect(result.pairing).toMatchObject({ turn: null, turnPausedUntilMs: null });
  const expected = {
    host: "localhost", port: 9123, path: "/", secure: false,
    config: { iceServers: stun.map(urls => ({ urls })), iceTransportPolicy: "all" },
  };
  expect(result.fromLink).toEqual(expected);
  expect(result.twoArgs).toEqual(expected);
});

test("isn't paired by a link without a pairing server it can use", async ({ context }) => {
  const id = deskId();
  await openDesk(context, id);
  for (const link of [
    `/index.html#peer=${id}&k=${TEST_CODE}`,
    phoneLink(id, TEST_CODE, { server: "http://peer.example.test/" }),
    phoneLink(id, TEST_CODE, { server: "localhost:9123" }),
  ]) {
    const phone = await context.newPage();
    await phone.goto(link);
    await expect(phone.locator(".screen-unpaired"), link).toBeVisible();
    await phone.close();
  }
});

test("forgets a saved pairing with no pairing server, and asks for a scan", async ({ page }) => {
  await page.goto("/index.html");
  await page.evaluate(() => localStorage.setItem("cmx-companion-pairing", JSON.stringify({ peer: "desk-x", server: null, deviceKey: "k" })));
  await page.goto("/index.html");
  await expect(page.locator(".screen-unpaired")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("cmx-companion-pairing"))).toBeNull();
});

test("suggests mobile data or another Wi-Fi when the connection stalls, and hides it once connected", async ({ context }) => {
  const id = deskId();
  const stalled = await openDesk(context, id, { stall: true });
  const phone = await openPhone(context, id);
  await expect(phone.locator(".trouble")).toBeHidden();
  await expect(phone.locator(".trouble")).toBeVisible({ timeout: 30_000 });
  await expect(phone.locator(".trouble")).toContainText("mobile data");
  await expect(phone.locator(".trouble")).toContainText("different Wi-Fi");
  // The hint opens the details, to see where it's stuck.
  await phone.locator(".trouble-details").click();
  await expect(phone.locator(".diagnostics-log")).toContainText("No direct connection");
  await phone.locator(".diagnostics-close").click();
  // The app comes back reachable: the phone's retry connects and the hint goes.
  await stalled.evaluate(() => window.desk.destroy());
  await stalled.close();
  await openDesk(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected", { timeout: 30_000 });
  await expect(phone.locator(".trouble")).toBeHidden();
});

test("tells which side's network gives a new public port per server, only when it can", async ({ page }) => {
  await page.goto("/index.html");
  const judge = (local, remote, stun) => page.evaluate(async ([local, remote, stun]) => {
    const { mappingVaries, networkCause } = await import("/connection.js");
    return { phone: mappingVaries(local, stun), computer: mappingVaries(remote, stun), cause: networkCause(local, remote, stun) };
  }, [local, remote, stun]);
  const c = (type, address = "", port = "", protocol = "udp") => ({ type, protocol, address, port });
  const host = c("host", "x.local", "5000");
  // The tester's log: the phone kept one mapping, the computer got one for each STUN server.
  const phone = [host, c("srflx", "198.51.100.1", "6000")];
  const computer = [host, c("srflx", "203.0.113.7", "40001"), c("srflx", "203.0.113.7", "40002")];
  expect(await judge(phone, computer, 2)).toEqual({ phone: false, computer: true, cause: "computer" });
  expect(await judge(computer, computer, 2)).toMatchObject({ cause: "both" });
  expect(await judge(computer, phone, 2)).toMatchObject({ cause: "phone" });
  // Two interfaces behind one NAT that keeps its mappings: one public address each.
  const twoNics = [host, c("host", "y.local", "5001"), c("srflx", "198.51.100.1", "6000"), c("srflx", "198.51.100.1", "6001")];
  expect(await judge(phone, twoNics, 2)).toMatchObject({ computer: false, cause: null });
  // The same public address from both servers counts once.
  expect(await judge(phone, [host, c("srflx", "198.51.100.1", "6000"), c("srflx", "198.51.100.1", "6000")], 2)).toMatchObject({ computer: false });
  // TCP candidates don't count.
  expect(await judge(phone, [host, c("srflx", "203.0.113.7", "1", "tcp"), c("srflx", "203.0.113.7", "2", "tcp")], 2)).toMatchObject({ computer: null });
  // One STUN server can't show it, nor can a side with no public address yet.
  expect(await judge(phone, computer, 1)).toEqual({ phone: null, computer: null, cause: null });
  expect(await judge([host], [host], 2)).toEqual({ phone: null, computer: null, cause: null });
});

test("says the computer's network stops a direct route when its candidates show it", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  await openDesk(context, id, { stall: true });
  const phone = await context.newPage();
  // Names that don't resolve: the phone gets no public address of its own, so only the computer's count.
  await phone.goto(phoneLink(id, TEST_CODE, { stun: ["stun:stun1.invalid:3478", "stun:stun2.invalid:3478"] }));
  // The page's wrapper, which records what the computer sends, is on the connection once it's set up.
  await expect.poll(() => phone.evaluate(() => Object.hasOwn(window.pcs.at(-1) ?? {}, "addIceCandidate"))).toBe(true);
  await phone.evaluate(async () => {
    const pc = window.pcs.at(-1);
    for (const candidate of [
      "candidate:1 1 udp 2122260223 0a1b2c3d-1111-2222-3333-444455556666.local 54321 typ host generation 0",
      "candidate:2 1 udp 1686052607 203.0.113.7 40001 typ srflx raddr 0.0.0.0 rport 0 generation 0",
      "candidate:3 1 udp 1686052351 203.0.113.7 40002 typ srflx raddr 0.0.0.0 rport 0 generation 0",
    ]) await pc.addIceCandidate({ candidate, sdpMid: "0" }).catch(() => {});
  });
  await expect(phone.locator(".trouble")).toBeVisible({ timeout: 30_000 });
  await expect(phone.locator(".trouble")).toContainText("The computer's network stops phones reaching it directly");
  await expect(phone.locator(".trouble")).not.toContainText("same Wi-Fi");
  await phone.locator(".trouble-details").click();
  const log = phone.locator(".diagnostics-log");
  await expect(log).toContainText("Connecting via the pairing server, 2 STUN servers");
  // The stats have none of what the computer sent, so it's told from what arrived.
  await expect(log).toContainText("The computer offered: host/udp, srflx/udp, srflx/udp");
  await expect(log).toContainText("The computer's network gives it a new public port for each server it reaches");
  await expect(log).not.toContainText("This phone's network");
  await expect(log).not.toContainText("203.0.113.7");
});

test("keeps Connection details on the newest line as lines arrive, unless scrolled up", async ({ context }) => {
  await recordPeerConnections(context);
  const id = deskId();
  await openDesk(context, id, { stall: true });
  const phone = await context.newPage();
  await phone.setViewportSize({ width: 360, height: 640 });
  await phone.goto(phoneLink(id, TEST_CODE));
  await expect.poll(() => phone.evaluate(() => Object.hasOwn(window.pcs.at(-1) ?? {}, "addIceCandidate"))).toBe(true);
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-details").click();
  const log = phone.locator(".diagnostics-log");
  const send = (from, count) => phone.evaluate(async ([from, count]) => {
    const pc = window.pcs.at(-1);
    for (let port = from; port < from + count; port++) {
      const candidate = `candidate:${port} 1 udp 2122260223 0a1b2c3d-1111-2222-3333-444455556666.local ${port} typ host generation 0`;
      await pc.addIceCandidate({ candidate, sdpMid: "0" }).catch(() => {});
    }
  }, [from, count]);
  const atEnd = () => log.evaluate(l => l.scrollHeight > l.clientHeight && l.scrollTop + l.clientHeight >= l.scrollHeight - 1);

  await send(50000, 60);
  await expect.poll(atEnd).toBe(true);

  const lines = () => log.evaluate(l => l.textContent.split("\n").length);
  const before = await lines();
  await log.evaluate(l => { l.scrollTop = 0; });
  await send(50100, 5);
  await expect.poll(lines).toBeGreaterThanOrEqual(before + 5);
  expect(await log.evaluate(l => l.scrollTop)).toBe(0);
});

// An empty version: the app couldn't read its own.
for (const [appVersion, says] of [["0.25.0", "version 0.25.0"], ["0.24.3", "version 0.24.3"], ["", "a version it doesn't say"]]) {
  test(`asks for an update and ends the pairing when the app is too old (${appVersion || "empty version"})`, async ({ context }) => {
    const id = deskId();
    const desk = await openDesk(context, id);
    await desk.evaluate(v => { window.desk.appVersion = v; }, appVersion);
    const phone = await openPhone(context, id);
    await expect(phone.locator(".screen-outdated")).toBeVisible();
    const text = phone.locator(".outdated-text");
    await expect(text).toContainText("needs claude-multiplex 0.26.0 or later");
    await expect(text).toContainText(says);
    await expect(text).toContainText("Update the app");
    // The app's phone icon, not the coloured emoji.
    await expect(text.locator(".icon-phone")).toHaveCount(1);
    await expect(text).not.toContainText("📱");
    await expect.poll(async () => (await deskReceived(desk)).some(m => m.type === "disconnect")).toBe(true);
    await expect(phone.locator(".screen-list")).toBeHidden();
    // Forgotten, so the page waits for a new scan rather than trying the old app again.
    await phone.goto("/index.html");
    await expect(phone.locator(".screen-unpaired")).toBeVisible();
  });
}

test("works with an app at or past the minimum version", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(() => { window.desk.appVersion = "0.31.2"; });
  const phone = await openPhone(context, id);
  await expect(phone.locator(".screen-list")).toBeVisible();
  await expect(phone.locator(".screen-outdated")).toBeHidden();
  await expect(phone.locator(".version")).toContainText("for claude-multiplex 0.26.0+");
});

test("compares versions part by part", async ({ page }) => {
  await page.goto("/index.html");
  const tooOld = (v, min) => page.evaluate(async ([v, min]) => (await import("/desktop-version.js")).desktopTooOld(v, min), [v, min]);
  expect(await tooOld("0.25.0", "0.25.0")).toBe(false);
  expect(await tooOld("0.25.1", "0.25.0")).toBe(false);
  expect(await tooOld("0.30.0", "0.25.0")).toBe(false);
  expect(await tooOld("1.0.0", "0.25.0")).toBe(false);
  expect(await tooOld("v0.25.0", "0.25.0")).toBe(false);
  expect(await tooOld("0.25.0-rc.1", "0.25.0")).toBe(false);
  expect(await tooOld("0.24.9", "0.25.0")).toBe(true);
  expect(await tooOld("0.9.0", "0.25.0")).toBe(true);
  expect(await tooOld("", "0.25.0")).toBe(true);
  expect(await tooOld(undefined, "0.25.0")).toBe(true);
  expect(await tooOld("dev", "0.25.0")).toBe(true);
});

test("loads PeerJS only if its bytes match the hash the page pins", async ({ context }) => {
  const id = deskId();
  await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  const tag = phone.locator('script[src*="unpkg.com/peerjs"]');
  await expect(tag).toHaveAttribute("integrity", /^sha384-[A-Za-z0-9+/]{64}$/);
  await expect(tag).toHaveAttribute("crossorigin", "anonymous");

  // Other bytes at that address, as from a tampered CDN: the browser refuses to run them.
  const tampered = await context.newPage();
  await tampered.route(PEERJS_URL, route => route.fulfill({
    contentType: "application/javascript", headers: { "Access-Control-Allow-Origin": "*" },
    body: "window.tampered = true;",
  }));
  await tampered.goto(phoneLink(deskId()));
  await expect.poll(() => tampered.evaluate(() => document.readyState)).toBe("complete");
  expect(await tampered.evaluate(() => ({ ran: window.tampered === true, peer: typeof window.Peer }))).toEqual({ ran: false, peer: "undefined" });
});

/** Makes the phone's own candidates read as TURN relay ones in the stats, as when it's allocated one. */
async function reportLocalRelay(context) {
  await context.addInitScript(() => {
    const real = RTCPeerConnection.prototype.getStats;
    RTCPeerConnection.prototype.getStats = async function (...args) {
      const report = await real.apply(this, args);
      const copy = new Map();
      report.forEach((s, id) => copy.set(id, s.type === "local-candidate" && window.relayOn !== false ? { ...s, candidateType: "relay" } : s));
      return copy;
    };
  });
}

const setVisible = (phone, visible) => phone.evaluate(v => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (v ? "visible" : "hidden") });
  document.dispatchEvent(new Event("visibilitychange"));
}, visible);

async function pairedWithClock(context) {
  await context.clock.install();
  const id = deskId();
  await openDesk(context, id);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  return phone;
}

const showRoute = async phone => {
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-details").click();
};

test("releases a relayed route after a minute hidden, keeps the pairing, and reconnects when shown", async ({ context }) => {
  await reportLocalRelay(context);
  const phone = await pairedWithClock(context);
  await showRoute(phone);
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: relayed");
  await setVisible(phone, false);
  await phone.clock.fastForward("01:00");
  await expect(phone.locator(".status")).toHaveText("Reconnecting…");
  await expect(phone.locator(".diagnostics-log")).toContainText("Relay released while the page is hidden");
  expect(await phone.evaluate(() => localStorage.getItem("cmx-companion-pairing"))).not.toBeNull();
  await expect(phone.locator(".screen-ended")).toBeHidden();
  await setVisible(phone, true);
  await expect(phone.locator(".status")).toHaveText("Connected");
});

test("releases a relayed route at once on pagehide", async ({ context }) => {
  await reportLocalRelay(context);
  const phone = await pairedWithClock(context);
  await showRoute(phone);
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: relayed");
  await phone.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(phone.locator(".status")).toHaveText("Reconnecting…");
  expect(await phone.evaluate(() => localStorage.getItem("cmx-companion-pairing"))).not.toBeNull();
});

test("keeps a direct route while hidden", async ({ context }) => {
  const phone = await pairedWithClock(context);
  await setVisible(phone, false);
  await phone.clock.fastForward("02:00");
  await phone.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(phone.locator(".status")).toHaveText("Connected");
});

test("keeps a relayed route that is hidden for under a minute", async ({ context }) => {
  await reportLocalRelay(context);
  const phone = await pairedWithClock(context);
  await showRoute(phone);
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: relayed");
  await setVisible(phone, false);
  await phone.clock.fastForward("00:59");
  await setVisible(phone, true);
  await phone.clock.fastForward("00:30");
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect(phone.locator(".diagnostics-log")).not.toContainText("Relay released");
});

test("keeps a relayed route while the page stays visible", async ({ context }) => {
  await reportLocalRelay(context);
  const phone = await pairedWithClock(context);
  await showRoute(phone);
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: relayed");
  await phone.clock.fastForward("10:00");
  await expect(phone.locator(".status")).toHaveText("Connected");
});

test("releases a relay that connects while the page is already hidden", async ({ context }) => {
  await reportLocalRelay(context);
  await context.clock.install();
  const id = deskId();
  const desk = await openDesk(context, id);
  const phone = await context.newPage();
  await phone.addInitScript(() => { window.relayOn = false; });
  await phone.goto(phoneLink(id));
  await expect(phone.locator(".status")).toHaveText("Connected");
  await showRoute(phone);
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: direct");
  await setVisible(phone, false);
  // The connection drops and comes back on the phone's own relay, with the page still hidden.
  await phone.evaluate(() => { window.relayOn = true; });
  await desk.evaluate(() => window.desk.closeConnection());
  await expect(phone.locator(".status")).toHaveText("Reconnecting…");
  await phone.clock.fastForward("00:02");
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect(phone.locator(".diagnostics-route")).toHaveText("Current route: relayed");
  await phone.clock.fastForward("01:00");
  await expect(phone.locator(".status")).toHaveText("Reconnecting…");
  await expect(phone.locator(".diagnostics-log")).toContainText("Relay released while the page is hidden");
  expect(await phone.evaluate(() => localStorage.getItem("cmx-companion-pairing"))).not.toBeNull();
});
