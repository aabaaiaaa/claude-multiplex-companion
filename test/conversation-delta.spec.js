import { test, expect } from "@playwright/test";
import { cspViolations, routePeerjs, watchCsp } from "./helpers.js";

test.beforeEach(async ({ context }) => {
  await routePeerjs(context);
  await watchCsp(context);
});
test.afterEach(async ({ context }) => { expect(await cspViolations(context)).toEqual([]); });

test.describe("conversation-delta.js", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/index.html");
    await page.evaluate(async () => { window.m = await import("/conversation-delta.js"); });
  });

  test("applyDelta gives the app's next message for every shared fixture case", async ({ page }) => {
    const results = await page.evaluate(async () => {
      const cases = await (await fetch("/test/fixtures/conversation_delta.json")).json();
      return cases.map(c => ({ name: c.name, got: m.applyDelta(c.prev, c.delta), next: c.next }));
    });
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r.got, r.name).toEqual(r.next);
  });

  test("applyDelta refuses a delta made from another base or session", async ({ page }) => {
    const out = await page.evaluate(async () => {
      const [c] = await (await fetch("/test/fixtures/conversation_delta.json")).json();
      return [
        m.applyDelta(c.prev, { ...c.delta, baseMtimeMs: c.prev.mtimeMs + 1 }),
        m.applyDelta(c.prev, { ...c.delta, sessionId: "other" }),
        m.applyDelta(null, c.delta),
      ];
    });
    expect(out).toEqual([null, null, null]);
  });

  test("applyDelta leaves lastResponseAtMs out when the delta has none", async ({ page }) => {
    const out = await page.evaluate(() => {
      const prev = { v: 1, type: "conversation", sessionId: "s", mtimeMs: 1, lastResponseAtMs: 5, entries: [{ kind: "turn", index: 0 }], hasEarlier: false };
      const d = { v: 1, type: "conversationDelta", sessionId: "s", baseMtimeMs: 1, mtimeMs: 2, first: 0, from: 1, entries: [{ kind: "turn", index: 1 }], hasEarlier: true };
      return m.applyDelta(prev, d);
    });
    expect(out).toEqual({ v: 1, type: "conversation", sessionId: "s", mtimeMs: 2, entries: [{ kind: "turn", index: 0 }, { kind: "turn", index: 1 }], hasEarlier: true });
    expect("lastResponseAtMs" in out).toBe(false);
  });
});
