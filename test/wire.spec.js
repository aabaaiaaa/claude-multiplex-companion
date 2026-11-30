import { test, expect } from "@playwright/test";
import { cspViolations, deskId, deskReceived, openDesk, openPhone, routePeerjs, watchCsp } from "./helpers.js";

test.beforeEach(async ({ context }) => {
  await routePeerjs(context);
  await watchCsp(context);
});
test.afterEach(async ({ context }) => { expect(await cspViolations(context)).toEqual([]); });

/** Text long enough that its message is worth compressing. */
const BIG = "The parser reads one token at a time. ".repeat(60);

test.describe("wire.js", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/index.html");
    await page.evaluate(async () => { window.m = await import("/wire.js"); });
  });

  test("round trips a message through gzip, Unicode and all", async ({ page }) => {
    const result = await page.evaluate(async text => {
      const message = { v: 1, type: "conversation", text };
      const data = await m.gzipJson(message);
      return {
        isBytes: data instanceof Uint8Array,
        gzipMagic: [data[0], data[1]],
        back: await m.gunzipJson(data),
        fromBuffer: await m.gunzipJson(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
      };
    }, `${BIG}✓ naïve 日本語`);
    expect(result.isBytes).toBe(true);
    expect(result.gzipMagic).toEqual([0x1f, 0x8b]);
    expect(result.back).toEqual({ v: 1, type: "conversation", text: `${BIG}✓ naïve 日本語` });
    expect(result.fromBuffer).toEqual(result.back);
  });

  test("reads the shared fixture's z example", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { message, data } = (await (await fetch("/test/fixtures/messages.json")).json()).zVector;
      const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
      return { message, size: JSON.stringify(message).length, back: await m.gunzipJson(bytes) };
    });
    expect(result.size).toBeGreaterThanOrEqual(1024);
    expect(result.back).toEqual(result.message);
  });

  test("compresses only large messages, and only once the app allows it", async ({ page }) => {
    const sent = await page.evaluate(async big => {
      const out = [];
      const wire = m.createWire(x => out.push(x), () => {});
      const large = { v: 1, type: "sendPrompt", sessionId: "s", text: big };
      const small = { v: 1, type: "sendPrompt", sessionId: "s", text: "hi" };
      wire.send(large);
      wire.send(small);
      const before = out.length;
      wire.allowCompressed(true);
      wire.send(small);
      wire.send(large);
      for (const type of m.NEVER_COMPRESSED) wire.send({ v: 1, type, text: big });
      await new Promise(r => setTimeout(r, 200));
      const kinds = await Promise.all(out.map(async x => (x.type === "z" ? { z: await m.gunzipJson(x.data) } : x)));
      return { before, kinds, neverCount: m.NEVER_COMPRESSED.length, min: m.COMPRESS_MIN_CHARS };
    }, BIG);
    expect(sent.min).toBe(1024);
    // Before the app allowed it, everything is plain, however big.
    expect(sent.before).toBe(2);
    expect(sent.kinds[0].text).toBe(BIG);
    expect(sent.kinds[2]).toMatchObject({ type: "sendPrompt", text: "hi" });
    expect(sent.kinds[3]).toEqual({ z: { v: 1, type: "sendPrompt", sessionId: "s", text: BIG } });
    // The never-compressed ones go plain in full.
    expect(sent.kinds.slice(4).map(x => x.type)).toEqual(sent.kinds.slice(4).map(x => x.type).filter(t => t !== "z"));
    expect(sent.kinds.slice(4)).toHaveLength(sent.neverCount);
  });

  test("keeps the threshold at 1024 characters of JSON", async ({ page }) => {
    const kinds = await page.evaluate(async () => {
      const out = [];
      const wire = m.createWire(x => out.push(x.type), () => {});
      wire.allowCompressed(true);
      const withLength = n => {
        const base = { v: 1, type: "sendPrompt", text: "" };
        return { ...base, text: "x".repeat(n - JSON.stringify(base).length) };
      };
      wire.send(withLength(1023));
      wire.send(withLength(1024));
      await new Promise(r => setTimeout(r, 200));
      return out;
    });
    expect(kinds).toEqual(["sendPrompt", "z"]);
  });

  test("sends a small message at once when nothing is ahead of it, and in order when something is", async ({ page }) => {
    const result = await page.evaluate(async big => {
      const out = [];
      const wire = m.createWire(x => out.push(x.type === "z" ? "z" : x.text), () => {});
      wire.allowCompressed(true);
      const msg = text => ({ v: 1, type: "sendPrompt", text });
      wire.send(msg("a"));
      const syncCount = out.length;
      wire.send(msg(big));
      wire.send(msg("b"));
      wire.send(msg(big));
      wire.send(msg("c"));
      const midCount = out.length;
      await new Promise(r => setTimeout(r, 300));
      return { syncCount, midCount, out };
    }, BIG);
    expect(result.syncCount).toBe(1);
    // Nothing overtakes the large one ahead of it.
    expect(result.midCount).toBe(1);
    expect(result.out).toEqual(["a", "z", "b", "z", "c"]);
  });

  test("delivers compressed and plain messages in arrival order", async ({ page }) => {
    const result = await page.evaluate(async big => {
      const got = [];
      const wire = m.createWire(() => {}, x => got.push(x.text));
      wire.allowCompressed(true);
      const z = async text => ({ v: 1, type: "z", data: await m.gzipJson({ v: 1, type: "conversation", text }) });
      const first = await z(big);
      // As PeerJS may hand it over: a plain ArrayBuffer rather than a Uint8Array.
      const second = await z(`${big}!`);
      second.data = second.data.buffer.slice(second.data.byteOffset, second.data.byteOffset + second.data.byteLength);
      wire.receive({ v: 1, type: "conversation", text: "plain-0" });
      const syncCount = got.length;
      wire.receive(first);
      wire.receive({ v: 1, type: "prompt", text: "plain-1" });
      wire.receive(second);
      wire.receive({ v: 1, type: "prompt", text: "plain-2" });
      const midCount = got.length;
      await new Promise(r => setTimeout(r, 300));
      return { syncCount, midCount, got: got.map(t => (t.length > 20 ? t.slice(-1) === "!" ? "z2" : "z1" : t)) };
    }, BIG);
    expect(result.syncCount).toBe(1);
    expect(result.midCount).toBe(1);
    expect(result.got).toEqual(["plain-0", "z1", "plain-1", "z2", "plain-2"]);
  });

  test("drops a compressed message it can't read, says so without its content, and goes on", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const got = [];
      const logs = [];
      const wire = m.createWire(() => {}, x => got.push(x.text), t => logs.push(t));
      wire.allowCompressed(true);
      wire.receive({ v: 1, type: "z", data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) });
      wire.receive({ v: 1, type: "z", data: "not bytes" });
      wire.receive({ v: 1, type: "z", data: await m.gzipJson({ v: 1, type: "z", data: new Uint8Array(0) }) });
      wire.receive({ v: 1, type: "prompt", text: "after" });
      await new Promise(r => setTimeout(r, 300));
      return { got, logs };
    });
    expect(result.got).toEqual(["after"]);
    expect(result.logs).toEqual(Array(3).fill("Couldn't read a compressed message"));
  });

  test("drops a compressed message that comes before the app allowed it, without unpacking it", async ({ page }) => {
    const result = await page.evaluate(async big => {
      const got = [];
      const logs = [];
      const unpacked = [];
      const wire = m.createWire(() => {}, x => got.push(x.text), t => logs.push(t));
      const real = globalThis.DecompressionStream;
      globalThis.DecompressionStream = class extends real { constructor(f) { super(f); unpacked.push(f); } };
      const z = { v: 1, type: "z", data: await m.gzipJson({ v: 1, type: "conversation", text: big }) };
      wire.receive(z);
      wire.receive({ v: 1, type: "prompt", text: "plain" });
      await new Promise(r => setTimeout(r, 200));
      const before = unpacked.length;
      wire.allowCompressed(true);
      wire.receive(z);
      await new Promise(r => setTimeout(r, 200));
      globalThis.DecompressionStream = real;
      return { got: got.map(t => (t === big ? "z" : t)), logs, before, after: unpacked.length };
    }, BIG);
    expect(result.before).toBe(0);
    expect(result.got).toEqual(["plain", "z"]);
    expect(result.logs).toEqual(["Couldn't read a compressed message"]);
    expect(result.after).toBe(1);
  });

  test("drops a compressed message that unpacks past the limit, and goes on", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const got = [];
      const logs = [];
      const limit = 64 * 1024;
      const wire = m.createWire(() => {}, x => got.push(x.text.length), t => logs.push(t), limit);
      wire.allowCompressed(true);
      const sized = n => ({ v: 1, type: "conversation", text: "x".repeat(n - JSON.stringify({ v: 1, type: "conversation", text: "" }).length) });
      wire.receive({ v: 1, type: "z", data: await m.gzipJson(sized(limit + 1)) });
      wire.receive({ v: 1, type: "z", data: await m.gzipJson(sized(limit)) });
      wire.receive({ v: 1, type: "prompt", text: "after" });
      await new Promise(r => setTimeout(r, 300));
      let threw = null;
      try { await m.gunzipJson(await m.gzipJson(sized(limit + 1)), limit); } catch (e) { threw = e.name; }
      return { got, logs, max: m.MAX_UNPACKED_BYTES, threw, limit };
    });
    expect(result.max).toBe(64 * 1024 * 1024);
    expect(result.threw).toBe("RangeError");
    expect(result.got).toEqual([result.limit - JSON.stringify({ v: 1, type: "conversation", text: "" }).length, 5]);
    expect(result.logs).toEqual(["Couldn't read a compressed message"]);
  });
});

/** Pairs with an app whose welcome carries `features`, and opens parser-work. */
async function openCompressed(context, features) {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(f => {
    window.desk.features = f;
    window.desk.sessions = window.desk.sessions.map(s => ({ ...s, live: true, canType: true, canResume: false }));
  }, features);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await phone.locator(".session-list li", { hasText: "parser-work" }).click();
  await expect(phone.locator(".screen-chat")).toBeVisible();
  return { desk, phone };
}

const sentPrompts = async desk => (await deskReceived(desk)).filter(m => m.type === "sendPrompt");
const compressedFromPhone = desk => desk.evaluate(() => window.desk.compressedIn);

test("says it takes compressed messages, and shows a conversation the app compressed", async ({ context }) => {
  const { desk, phone } = await openCompressed(context, ["compressed"]);
  const hello = (await deskReceived(desk)).find(m => m.type === "hello");
  expect(hello.features).toContain("compressed");
  const text = `${BIG}END`;
  await desk.evaluate(async t => {
    await window.desk.sendCompressed({
      type: "conversation", sessionId: "session-1", mtimeMs: 1700000100000, lastResponseAtMs: 1700000100000,
      entries: [{ kind: "turn", index: 9, prompt: "Compressed question", items: [{ kind: "text", text: t }] }], hasEarlier: false,
    });
    // A small one straight after must not overtake it.
    window.desk.send({ type: "prompt", sessionId: "session-1", card: { id: "c1", kind: "confirm", title: "After it", body: "", options: [{ label: "OK" }] } });
  }, text);
  await expect(phone.locator(".screen-chat")).toContainText("Compressed question");
  await expect(phone.locator(".screen-chat")).toContainText("END");
  await expect(phone.locator(".card")).toContainText("After it");
});

test("compresses its own large messages once the app's welcome names compressed", async ({ context }) => {
  const { desk, phone } = await openCompressed(context, ["compressed"]);
  const ask = `${BIG}done`;
  await phone.locator(".prompt-input").fill(ask);
  await phone.locator(".send").click();
  await expect.poll(() => sentPrompts(desk)).toMatchObject([{ sessionId: "session-1", text: ask }]);
  expect(await compressedFromPhone(desk)).toEqual(["sendPrompt"]);
  // A small one after it arrives plain, and after.
  await phone.locator(".prompt-input").fill("short");
  await phone.locator(".send").click();
  await expect.poll(() => sentPrompts(desk).then(p => p.map(x => x.text))).toEqual([ask, "short"]);
  expect(await compressedFromPhone(desk)).toEqual(["sendPrompt"]);
});

test("sends large messages plain to an app that doesn't name compressed", async ({ context }) => {
  const { desk, phone } = await openCompressed(context, []);
  const ask = `${BIG}done`;
  await phone.locator(".prompt-input").fill(ask);
  await phone.locator(".send").click();
  await expect.poll(() => sentPrompts(desk)).toMatchObject([{ text: ask }]);
  expect(await compressedFromPhone(desk)).toEqual([]);
});
