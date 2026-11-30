import { test, expect } from "@playwright/test";
import { deskId, deskReceived, openDesk, openPhone, phoneLink, routePeerjs, watchCsp, cspViolations } from "./helpers.js";

test.beforeEach(async ({ context }) => {
  await routePeerjs(context);
  await watchCsp(context);
});
// The page runs under its Content Security Policy throughout, with nothing it needs refused.
test.afterEach(async ({ context }) => { expect(await cspViolations(context)).toEqual([]); });

const STATUS = { idle: "idle", processing: "processing", waiting: "your turn", attention: "needs input", resumable: "stopped" };
/** A session row as the app sends it: its status and whether it's your turn follow its state,
 *  unless `extra` says otherwise (a `detail` of what's still running means it isn't). */
function sessionRow(id, name, state, extra = {}) {
  const base = {
    id, name, state, live: state !== "resumable", canType: state !== "resumable", pending: false,
    canResume: state === "resumable", detail: "", ...extra,
  };
  const awaiting = base.pending || state === "attention" || (state === "waiting" && !base.detail);
  const groupKey = awaiting ? "awaiting" : { idle: "idle", resumable: "resumable" }[state] ?? "processing";
  const group = { awaiting: "Awaiting input", processing: "Processing", idle: "Idle", resumable: "Resumable" }[groupKey];
  return { status: STATUS[state], awaiting, group, groupKey, ...base };
}

const LIVE = [sessionRow("session-1", "parser-work", "idle"), sessionRow("session-2", "docs", "resumable")];

async function paired(context, sessions) {
  const id = deskId();
  const desk = await openDesk(context, id);
  if (sessions) await desk.evaluate(s => { window.desk.sessions = s; }, sessions);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect(phone.locator(".session-list li")).not.toHaveCount(0);
  return { desk, phone };
}

const lastOfType = async (desk, type) => (await deskReceived(desk)).filter(m => m.type === type).at(-1);

async function openFirst(phone, desk) {
  await phone.locator(".session-list li", { hasText: "parser-work" }).click();
  await expect(phone.locator(".screen-chat")).toBeVisible();
  await expect.poll(() => lastOfType(desk, "openSession")).toMatchObject({ sessionId: "session-1" });
}

const sendCard = (desk, card) => desk.evaluate(c => window.desk.send({ type: "prompt", sessionId: "session-1", card: c }), card);

test("lists the sessions with their state, and marks one waiting on you", async ({ context }) => {
  const { phone } = await paired(context);
  const rows = phone.locator(".session-list li");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("parser-work");
  await expect(rows.nth(0).locator(".badge-status")).toHaveText("your turn");
  await expect(rows.nth(0)).toHaveAttribute("data-pending", "1");
  await expect(rows.nth(1)).toContainText("docs");
  await expect(rows.nth(1).locator(".badge-status")).toHaveText("stopped");
  await expect(rows.nth(1)).toHaveAttribute("data-pending", "0");
  await expect(phone.locator(".session-list .detail"), "nothing's still running").toHaveCount(0);
});

test("shows the sessions in the app's sidebar groups and order, each group with its count", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  // As the app sends them: by group, newest first within each.
  await desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }), [
    sessionRow("s-a", "review", "attention"),
    sessionRow("s-b", "parser-work", "waiting"),
    sessionRow("s-c", "build", "processing"),
    sessionRow("s-d", "docs", "resumable"),
    sessionRow("s-e", "notes", "resumable"),
  ]);
  const groups = phone.locator(".session-list .session-group");
  await expect(groups.locator(".session-group-label")).toHaveText(["Awaiting input (2)", "Processing (1)", "Resumable (2)"]);
  await expect(groups.nth(0).locator("li .name")).toHaveText(["review", "parser-work"]);
  await expect(groups.nth(2).locator("li .name")).toHaveText(["docs", "notes"]);
  // Grouped by folder at the PC instead: the app's folder names head the groups.
  await desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }), [
    sessionRow("s-a", "review", "attention", { group: "app", groupKey: "app" }),
    sessionRow("s-c", "build", "processing", { group: "app", groupKey: "app" }),
    sessionRow("s-b", "parser-work", "waiting", { group: "parser", groupKey: "parser" }),
  ]);
  await expect(groups.locator(".session-group-label")).toHaveText(["app (2)", "parser (1)"]);
  // Opening a row still works from inside its group.
  await groups.nth(1).locator("li", { hasText: "parser-work" }).click();
  await expect(phone.locator(".screen-chat")).toBeVisible();
});

test("says what a finished turn is still running, and buzzes only once it's your turn", async ({ context }) => {
  await context.addInitScript(() => {
    window.buzzes = [];
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: pattern => { window.buzzes.push(pattern); return true; } });
  });
  const { desk, phone } = await paired(context, [sessionRow("session-1", "parser-work", "processing")]);
  const send = rows => desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }), rows);
  const row = phone.locator(".session-list li");
  await send([sessionRow("session-1", "parser-work", "waiting", { status: "waiting on 2 agents", detail: "Still running: 2 agents" })]);
  await expect(row.locator(".badge-status")).toHaveText("waiting on 2 agents");
  await expect(row.locator(".detail")).toHaveText("Still running: 2 agents");
  // The detail runs along the bottom of the row, under the name.
  const nameBox = await row.locator(".name").boundingBox();
  const detailBox = await row.locator(".detail").boundingBox();
  expect(detailBox.y).toBeGreaterThanOrEqual(nameBox.y + nameBox.height);
  await phone.waitForTimeout(300);
  expect(await phone.evaluate(() => window.buzzes), "still working: not your turn yet").toEqual([]);
  await expect(row).toHaveAttribute("data-unseen", "0");

  await send([sessionRow("session-1", "parser-work", "waiting")]);
  await expect(row.locator(".badge-status")).toHaveText("your turn");
  await expect(row.locator(".detail")).toHaveCount(0);
  await expect.poll(() => phone.evaluate(() => window.buzzes)).toEqual([[200, 100, 200]]);
  await expect(row).toHaveAttribute("data-unseen", "1");
});

test("shows a session's chat with each run of tool calls collapsed", async ({ context }) => {
  const { desk, phone } = await paired(context);
  await openFirst(phone, desk);
  await expect(phone.locator(".title")).toHaveText("parser-work");
  await expect(phone.locator(".chat .you").first()).toHaveText("Add a test for the parser");
  await expect(phone.locator(".chat .claude").first()).toHaveText("I'll look at the parser first.");
  const tools = phone.locator(".chat details.tools");
  await expect(tools.locator("summary")).toHaveText("2 tool calls");
  await expect(tools.locator("li").first()).toBeHidden();
  await tools.locator("summary").click();
  await expect(tools.locator("li")).toHaveText(["Read parser.ts", "Grep \"parse\""]);
});

test("goes back to the list and closes the session", async ({ context }) => {
  const { desk, phone } = await paired(context);
  await openFirst(phone, desk);
  await phone.locator(".back").click();
  await expect(phone.locator(".screen-list")).toBeVisible();
  await expect.poll(() => lastOfType(desk, "closeSession")).toBeDefined();
});

test("sends a typed prompt to the session", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await phone.locator(".prompt-input").fill("Add a test for the parser");
  await phone.locator(".send").click();
  await expect.poll(() => lastOfType(desk, "sendPrompt")).toMatchObject({ sessionId: "session-1", text: "Add a test for the parser" });
  await expect(phone.locator(".prompt-input")).toHaveValue("");
});

test("can't send a prompt to a session that isn't running", async ({ context }) => {
  const { phone } = await paired(context, LIVE);
  await phone.locator(".session-list li", { hasText: "docs" }).click();
  await expect(phone.locator(".prompt-input")).toBeDisabled();
  await expect(phone.locator(".prompt-reason")).toContainText("isn't running");
});

test("answers a permission prompt, with the prompt box off until it's answered", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, { id: "card-1", kind: "permission", toolName: "Bash", summary: "npm test",
    options: [{ label: "Yes" }, { label: "Yes, and don't ask again" }, { label: "No" }] });
  const card = phone.locator(".card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Bash");
  await expect(card.locator(".summary")).toHaveText("npm test");
  await expect(phone.locator(".prompt-input")).toBeDisabled();
  await expect(card.locator("button")).toHaveText(["Yes", "Yes, and don't ask again", "No"]);
  await card.locator("button", { hasText: "Yes, and don't ask again" }).click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ sessionId: "session-1", cardId: "card-1", choice: { kind: "option", index: 1 } });
  await sendCard(desk, null);
  await expect(card).toBeHidden();
  await expect(phone.locator(".prompt-input")).toBeEnabled();
});

const question = (multiSelect, extra = {}) => ({
  header: "Name", question: "Which name should the helper use?", multiSelect,
  options: [{ label: "parseLine", description: "Matches the other helpers" }, { label: "readLine" }, { label: "lineOf" }], ...extra,
});

test("answers a single-choice question with one tap, or with your own words", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, { id: "card-2", kind: "question", questions: [question(false)] });
  const card = phone.locator(".card");
  await expect(card).toContainText("Which name should the helper use?");
  await expect(card).toContainText("Matches the other helpers");
  await card.locator("button.option", { hasText: "readLine" }).click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "card-2", choice: { kind: "option", index: 1 } });

  await sendCard(desk, { id: "card-3", kind: "question", questions: [question(false)] });
  await card.locator(".other-input").fill("Call it parseRow");
  await card.locator(".other-send").click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "card-3", choice: { kind: "text", text: "Call it parseRow" } });
});

const planCard = (id, extra = {}) => ({
  id, kind: "plan", plan: "## Add a parser test\n\n1. Add a case for an **empty** line.\n2. Run the tests.", cut: false,
  options: [{ label: "Yes, and use auto mode" }, { label: "Yes, manually approve edits" }, { label: "Tell Claude what to change", input: true }],
  ...extra,
});

test("answers Claude's plan with one of its options, or with feedback", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, planCard("plan-1"));
  const card = phone.locator(".card");
  await expect(card.locator(".card-title")).toHaveText("Claude's plan");
  await expect(card.locator(".plan")).toContainText("1. Add a case for an empty line.");
  // Formatted as Claude's replies are.
  await expect(card.locator(".plan strong")).toHaveText("empty");
  await expect(card.locator(".plan-cut")).toHaveCount(0);
  await expect(phone.locator(".prompt-input")).toBeDisabled();
  // The choices are buttons; the feedback entry is a text box, not a button.
  await expect(card.locator("button.option")).toHaveText(["Yes, and use auto mode", "Yes, manually approve edits"]);
  await expect(card.locator(".other-input")).toHaveAttribute("placeholder", "Tell Claude what to change");
  await card.locator("button.option", { hasText: "Yes, manually approve edits" }).click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "plan-1", choice: { kind: "option", index: 1 } });
  await expect(card.locator("button.option").first()).toBeDisabled();

  await sendCard(desk, planCard("plan-2"));
  await card.locator(".other-send").click();
  // Nothing typed, nothing sent.
  expect((await lastOfType(desk, "answer")).cardId).toBe("plan-1");
  await card.locator(".other-input").fill("Test the parser's errors too");
  await card.locator(".other-send").click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "plan-2", choice: { kind: "text", text: "Test the parser's errors too" } });
});

test("says when the plan is longer than it shows, and keeps the options in reach under a long one", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, planCard("plan-3", { plan: Array.from({ length: 200 }, (_, n) => `Step ${n}.`).join("\n"), cut: true }));
  const card = phone.locator(".card");
  await expect(card.locator(".plan-cut")).toHaveText("The plan is longer than this. The rest is in the app.");
  // The plan scrolls on its own: the first option shows without scrolling the card.
  await expect(card.locator("button.option").first()).toBeInViewport();
  const plan = await card.locator(".plan").evaluate(e => ({ scroll: e.scrollHeight, client: e.clientHeight }));
  expect(plan.scroll).toBeGreaterThan(plan.client);
});

const longPlan = id => planCard(id, { plan: Array.from({ length: 200 }, (_, n) => `Step ${n}.`).join("\n") });

test("keeps your place in a plan, and what you've typed, as the sessions update", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, longPlan("plan-4"));
  const card = phone.locator(".card");
  const plan = card.locator(".plan");
  await expect(plan).toContainText("Step 199.");
  await plan.evaluate(e => { e.scrollTop = 500; });
  await card.locator(".other-input").fill("Split step 3");
  // The app may send the same card again, and any session's change sends the list again.
  await sendCard(desk, longPlan("plan-4"));
  await desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }),
    [sessionRow("session-1", "parser-work", "attention"), sessionRow("session-2", "docs", "processing")]);
  await expect(phone.locator(".session-list li", { hasText: "docs" }).locator(".badge-status")).toHaveText("processing");
  expect(await plan.evaluate(e => e.scrollTop)).toBe(500);
  await expect(card.locator(".other-input")).toHaveValue("Split step 3");
  // A new card starts at its top.
  await sendCard(desk, longPlan("plan-5"));
  await expect(card.locator(".other-input")).toHaveValue("");
  expect(await plan.evaluate(e => e.scrollTop)).toBe(0);
});

test("scrolling past either end of the card doesn't scroll the chat behind it", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await liveWindow(desk, 30, 39);
  await expect(phone.locator(".chat .you")).toHaveCount(10);
  const card = phone.locator(".card");
  /** Wheels over `target` past the end `dy` points at, and says how far the page moved. */
  const pageMoves = async (target, dy) => {
    await target.evaluate((e, down) => { e.scrollTop = down ? e.scrollHeight : 0; }, dy > 0);
    // Midway down the chat, so it could move either way (and away from the top, which loads more).
    const before = await phone.evaluate(() => {
      window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) / 2);
      return window.scrollY;
    });
    const box = await target.boundingBox();
    await phone.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await phone.mouse.wheel(0, dy);
    // Time for the wheel's scroll to land, so a still page means it didn't move.
    await phone.waitForTimeout(300);
    return (await phone.evaluate(() => window.scrollY)) - before;
  };

  await sendCard(desk, longPlan("plan-6"));
  await expect(card.locator(".plan")).toContainText("Step 199.");
  expect(await pageMoves(card.locator(".plan"), 400), "past the plan's end").toBe(0);
  expect(await pageMoves(card.locator(".plan"), -400), "past the plan's start").toBe(0);

  // A card taller than its room scrolls as a whole.
  await sendCard(desk, { id: "card-long", kind: "permission", toolName: "Bash", summary: "npm test\n".repeat(80),
    options: [{ label: "Yes" }, { label: "No" }] });
  await expect(card.locator(".summary")).toContainText("npm test");
  expect(await card.evaluate(e => e.scrollHeight > e.clientHeight), "the card overflows").toBe(true);
  expect(await pageMoves(card, 400), "past the card's end").toBe(0);
  expect(await pageMoves(card, -400), "past the card's start").toBe(0);
});

test("says to answer in the app a card it doesn't know, from a newer app", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, { id: "card-x", kind: "somethingNew", options: [] });
  await expect(phone.locator(".card")).toHaveText("Answer this prompt in the app.");
});

test("answers a multi-select question with the ticked options", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, { id: "card-4", kind: "question", questions: [question(true)] });
  const card = phone.locator(".card");
  await card.getByLabel("parseLine").check();
  await card.getByLabel("lineOf").check();
  await card.locator(".submit").click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "card-4", choice: { kind: "options", indices: [0, 2] } });
});

test("answers several questions at once, one choice each", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, { id: "card-5", kind: "question", questions: [
    question(false),
    { header: "Tests", question: "Add tests too?", multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] },
  ] });
  const card = phone.locator(".card");
  await expect(card.locator(".submit")).toBeDisabled();
  await card.locator("fieldset").nth(0).getByLabel("lineOf").check();
  await card.locator("fieldset").nth(1).getByLabel("No").check();
  await card.locator(".submit").click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "card-5", choice: { kind: "options", indices: [2, 1] } });
});

const MIXED = { id: "card-6", kind: "question", questions: [
  { header: "Tests", question: "Add tests too?", multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] },
  question(true),
] };

test("answers several questions where one is ticked, with picks, for an app that types them", async ({ context }) => {
  const { desk, phone } = await openWithFeatures(context, LIVE, ["mixedQuestions"]);
  await sendCard(desk, MIXED);
  const card = phone.locator(".card");
  const [picked, ticked] = [card.locator("fieldset").nth(0), card.locator("fieldset").nth(1)];
  await expect(picked.locator("input[type=radio]")).toHaveCount(2);
  await expect(ticked.locator("input[type=checkbox]")).toHaveCount(3);
  await picked.getByLabel("No").check();
  await expect(card.locator(".submit"), "the ticked question needs a tick too").toBeDisabled();
  await ticked.getByLabel("parseLine").check();
  await ticked.getByLabel("lineOf").check();
  await card.locator(".submit").click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "card-6", choice: { kind: "picks", picks: [[1], [0, 2]] } });
});

test("says to answer in the app several questions where one is ticked, for an app that can't type them", async ({ context }) => {
  const { desk, phone } = await openWithFeatures(context, LIVE, []);
  await sendCard(desk, MIXED);
  await expect(phone.locator(".card")).toHaveText("Answer this prompt in the app.");
});

// What the app sent and what was typed, none of which may be on the page while it isn't connected.
const SECRETS = ["parser-work", "Add a test for the parser", "look at the parser first", "secret-card-summary", "of $12.40", "secret-toast", "half-typed note"];

/** A session open with its conversation, a card, the usage readout, a toast and typed text. */
async function filledIn(context) {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await expect(phone.locator(".chat .you")).toHaveText("Add a test for the parser");
  // Typed before the card comes, which then holds the prompt box.
  await phone.locator(".prompt-input").fill("half-typed note");
  await sendCard(desk, { id: "card-7", kind: "permission", toolName: "Bash", summary: "secret-card-summary", options: [{ label: "Yes" }, { label: "No" }] });
  await expect(phone.locator(".card")).toContainText("secret-card-summary");
  await desk.evaluate(() => window.desk.send({ type: "usage", usage: { percent: 42, dailyUsd: 12.4, level: "ok" } }));
  await expect(phone.locator(".usage")).toHaveText("42% of $12.40 today");
  await desk.evaluate(() => window.desk.send({ type: "error", message: "secret-toast" }));
  await expect(phone.locator(".toast")).toHaveText("secret-toast");
  await expect(phone.locator(".title")).toHaveText("parser-work");
  return { desk, phone };
}

/** Whether the page holds none of `SECRETS`: in its DOM, shown or not, or in the prompt box. */
async function expectNothingShown(phone) {
  const { text, value } = await phone.evaluate(() => ({ text: document.body.textContent, value: document.querySelector(".prompt-input").value }));
  for (const s of SECRETS) expect(text, s).not.toContain(s);
  expect(value).toBe("");
}

test("shows nothing from the app while reconnecting, then fetches it again and puts the typed text back", async ({ context }) => {
  const { desk, phone } = await filledIn(context);
  await desk.evaluate(() => { window.desk.refuse = true; window.desk.closeConnection(); });
  await expect(phone.locator(".status")).toHaveText("Reconnecting…");
  // Still in the session, saying so, with none of it shown.
  await expect(phone.locator(".screen-chat")).toBeVisible();
  await expect(phone.locator(".chat")).toHaveText("Reconnecting…");
  await expect(phone.locator(".composer")).toBeHidden();
  await expect(phone.locator(".usage")).toBeHidden();
  await expectNothingShown(phone);
  const opened = (await deskReceived(desk)).filter(m => m.type === "openSession").length;
  await desk.evaluate(() => { window.desk.refuse = false; });
  await expect(phone.locator(".status")).toHaveText("Connected", { timeout: 30_000 });
  await expect.poll(async () => (await deskReceived(desk)).filter(m => m.type === "openSession").length).toBe(opened + 1);
  expect(await lastOfType(desk, "openSession")).toMatchObject({ sessionId: "session-1" });
  await expect(phone.locator(".chat .you")).toHaveText("Add a test for the parser");
  await expect(phone.locator(".title")).toHaveText("parser-work");
  await expect(phone.locator(".prompt-input")).toHaveValue("half-typed note");
});

test("goes to the list after reconnecting when the open session has gone, dropping its typed text", async ({ context }) => {
  const { desk, phone } = await filledIn(context);
  await desk.evaluate(() => { window.desk.refuse = true; window.desk.closeConnection(); });
  await expect(phone.locator(".status")).toHaveText("Reconnecting…");
  await desk.evaluate(s => { window.desk.sessions = s; window.desk.refuse = false; }, LIVE.slice(1));
  await expect(phone.locator(".status")).toHaveText("Connected", { timeout: 30_000 });
  await expect(phone.locator(".screen-list")).toBeVisible();
  await expect(phone.locator(".session-list li")).toHaveText(/docs/);
  await expect(phone.locator(".prompt-input")).toHaveValue("");
});

test("shows nothing from the app, typed text included, once the app ends the pairing", async ({ context }) => {
  const { desk, phone } = await filledIn(context);
  await desk.evaluate(() => window.desk.send({ type: "goodbye", reason: "disconnected" }));
  await expect(phone.locator(".screen-ended")).toBeVisible();
  await expectNothingShown(phone);
  await expect(phone.locator(".composer")).toBeHidden();
  await expect(phone.locator(".title")).toHaveText("Sessions");
});

test("shows nothing from the app, typed text included, once disconnected from the menu", async ({ context }) => {
  await context.addInitScript(() => { window.close = () => {}; });
  const { phone } = await filledIn(context);
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-disconnect").click();
  await expect(phone.locator(".screen-left")).toBeVisible();
  await expectNothingShown(phone);
  await expect(phone.locator(".composer")).toBeHidden();
});

test("shows an error from the app", async ({ context }) => {
  const { desk, phone } = await paired(context);
  await desk.evaluate(() => window.desk.send({ type: "error", message: "That prompt was already answered" }));
  await expect(phone.locator(".toast")).toHaveText("That prompt was already answered");
});

test("fits a phone screen without sideways scrolling", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await sendCard(desk, { id: "card-6", kind: "permission", toolName: "Bash", summary: "x".repeat(400), options: [{ label: "Yes" }, { label: "No" }] });
  await expect(phone.locator(".card")).toBeVisible();
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

const conversation = (desk, prompts) => desk.evaluate(p => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
  entries: p.map((prompt, index) => ({ kind: "turn", index, prompt, items: [{ kind: "text", text: "Done." }] })) }), prompts);

test("shows a sent prompt as pending until the transcript has it", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await conversation(desk, ["Run the tests"]);
  await expect(phone.locator(".chat .you:not(.ghost)")).toHaveCount(1);
  await phone.locator(".prompt-input").fill("Run the tests");
  await phone.locator(".send").click();
  const ghost = phone.locator(".chat .you.ghost");
  await expect(ghost).toHaveText("Run the tests");
  await expect(phone.locator(".ghost-note")).toHaveText(/^Sent (just now|\d+ seconds? ago), waiting for Claude$/);
  // A refresh without the new prompt keeps it pending, even though the same words are there from before.
  await conversation(desk, ["Run the tests"]);
  await expect(ghost).toHaveCount(1);
  await conversation(desk, ["Run the tests", "Run the tests"]);
  await expect(ghost).toHaveCount(0);
  await expect(phone.locator(".chat .you")).toHaveText(["Run the tests", "Run the tests"]);
});

test("takes a refused prompt off the chat and puts it back in the box", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await phone.locator(".prompt-input").fill("Add a test");
  await phone.locator(".send").click();
  await expect(phone.locator(".chat .you.ghost")).toHaveText("Add a test");
  await desk.evaluate(() => window.desk.send({ type: "error", message: "That session can't take a prompt right now" }));
  await expect(phone.locator(".chat .you.ghost")).toHaveCount(0);
  await expect(phone.locator(".prompt-input")).toHaveValue("Add a test");
});

test("keeps the header and the prompt box on screen while the chat scrolls, with the version under the box", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await conversation(desk, Array.from({ length: 40 }, (_, n) => `Prompt number ${n}`));
  await expect(phone.locator(".chat .you")).toHaveCount(40);
  await phone.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
  const viewport = phone.viewportSize();
  const header = await phone.locator(".top").boundingBox();
  const footer = await phone.locator(".bottom").boundingBox();
  expect(header.y).toBe(0);
  expect(Math.round(footer.y + footer.height)).toBe(viewport.height);
  const box = await phone.locator(".prompt-form").boundingBox();
  const version = await phone.locator(".bottom .version").boundingBox();
  expect(version.y).toBeGreaterThan(box.y + box.height - 1);
});

test("goes back to the sessions from the menu", async ({ context }) => {
  const { desk, phone } = await paired(context);
  await openFirst(phone, desk);
  await phone.locator(".menu-button").click();
  await expect(phone.locator(".menu")).toBeVisible();
  await phone.locator(".menu-sessions").click();
  await expect(phone.locator(".menu")).toBeHidden();
  await expect(phone.locator(".screen-list")).toBeVisible();
  await expect.poll(() => lastOfType(desk, "closeSession")).toBeDefined();
});

test("closes the menu on a tap elsewhere", async ({ context }) => {
  const { phone } = await paired(context);
  await phone.locator(".menu-button").click();
  await expect(phone.locator(".menu")).toBeVisible();
  await phone.locator("main").click({ position: { x: 5, y: 5 } });
  await expect(phone.locator(".menu")).toBeHidden();
});

test("starts a session that isn't running, then lets you type into it", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await phone.locator(".session-list li", { hasText: "docs" }).click();
  const start = phone.locator(".resume");
  await expect(start).toHaveText("Start this session");
  await expect(phone.locator(".prompt-input")).toBeDisabled();
  await start.click();
  await expect.poll(() => lastOfType(desk, "resumeSession")).toMatchObject({ sessionId: "session-2" });
  await expect(start).toHaveText("Starting…");
  await expect(start).toBeDisabled();
  await desk.evaluate(rows => window.desk.send({ type: "sessions", sessions: rows }),
    [LIVE[0], sessionRow("session-2", "docs", "idle")]);
  await expect(start).toBeHidden();
  await expect(phone.locator(".prompt-input")).toBeEnabled();
});

const overBudget = { id: "card-9", kind: "confirm", title: "You appear to have reached your usage limit",
  body: "You're spending faster today than a sustainable pace. Not blocked — just flagging it.",
  options: [{ label: "Continue anyway" }, { label: "Cancel" }] };

test("answers the app's over-budget question before it starts a session", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await phone.locator(".session-list li", { hasText: "docs" }).click();
  await phone.locator(".resume").click();
  await expect.poll(() => lastOfType(desk, "resumeSession")).toMatchObject({ sessionId: "session-2" });
  await desk.evaluate(card => window.desk.send({ type: "prompt", sessionId: "session-2", card }), overBudget);
  const card = phone.locator(".card");
  await expect(card).toContainText("You appear to have reached your usage limit");
  await expect(card).toContainText("Not blocked");
  await expect(card.locator("button")).toHaveText(["Continue anyway", "Cancel"]);
  await expect(phone.locator(".resume"), "the question replaces the start button").toBeHidden();
  await card.locator("button", { hasText: "Continue anyway" }).click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ sessionId: "session-2", cardId: "card-9", choice: { kind: "option", index: 0 } });
});

test("says the session wasn't started when the over-budget question is cancelled", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await phone.locator(".session-list li", { hasText: "docs" }).click();
  await phone.locator(".resume").click();
  await desk.evaluate(card => window.desk.send({ type: "prompt", sessionId: "session-2", card }), overBudget);
  await phone.locator(".card button", { hasText: "Cancel" }).click();
  await expect.poll(() => lastOfType(desk, "answer")).toMatchObject({ cardId: "card-9", choice: { kind: "option", index: 1 } });
  // As the app answers a cancel: the question goes, and it says so.
  await desk.evaluate(() => {
    window.desk.send({ type: "prompt", sessionId: "session-2", card: null });
    window.desk.send({ type: "error", message: "Not started" });
  });
  await expect(phone.locator(".toast")).toHaveText("Not started");
  await expect(phone.locator(".card")).toBeHidden();
  await expect(phone.locator(".resume")).toHaveText("Start this session");
  await expect(phone.locator(".resume")).toBeEnabled();
});

/** Pairs with an app whose welcome carries `features`, and opens parser-work. */
async function openWithFeatures(context, sessions, features) {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(([s, f]) => { window.desk.sessions = s; window.desk.features = f; }, [sessions, features]);
  const phone = await openPhone(context, id);
  await expect(phone.locator(".status")).toHaveText("Connected");
  await phone.locator(".session-list li", { hasText: "parser-work" }).click();
  await expect(phone.locator(".screen-chat")).toBeVisible();
  return { desk, phone };
}

const CERT_FAILED = [sessionRow("session-1", "parser-work", "waiting", { certError: true }), LIVE[1]];

test("offers a restart after a certificate error, and drops it once the session restarted", async ({ context }) => {
  const { desk, phone } = await openWithFeatures(context, CERT_FAILED, ["certRestart"]);
  const notice = phone.locator(".cert-restart");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("This looks like a certificate error.");
  const restart = phone.locator(".restart");
  await restart.click();
  await expect.poll(() => lastOfType(desk, "restartSession")).toMatchObject({ sessionId: "session-1" });
  await expect(restart).toHaveText("Restarting…");
  await expect(restart).toBeDisabled();
  await desk.evaluate(rows => window.desk.send({ type: "sessions", sessions: rows }),
    [sessionRow("session-1", "parser-work", "idle", { certError: false }), LIVE[1]]);
  await expect(notice).toBeHidden();
});

test("lets you try the restart again when the app refuses it", async ({ context }) => {
  const { desk, phone } = await openWithFeatures(context, CERT_FAILED, ["certRestart"]);
  await phone.locator(".restart").click();
  await expect.poll(() => lastOfType(desk, "restartSession")).toBeDefined();
  await desk.evaluate(() => window.desk.send({ type: "error", message: "Couldn't restart that session" }));
  await expect(phone.locator(".toast")).toHaveText("Couldn't restart that session");
  await expect(phone.locator(".restart")).toHaveText("Restart session");
  await expect(phone.locator(".restart")).toBeEnabled();
});

test("offers no restart to an app that doesn't take it", async ({ context }) => {
  const { phone } = await openWithFeatures(context, CERT_FAILED, []);
  await expect(phone.locator(".prompt-input")).toBeEnabled();
  await expect(phone.locator(".cert-restart")).toBeHidden();
});

test("keeps the screen on from the menu, and remembers it", async ({ context }) => {
  await context.addInitScript(() => {
    window.wakeCalls = [];
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: {
      request: async type => {
        window.wakeCalls.push(type);
        const lock = new EventTarget();
        lock.release = async () => { window.wakeCalls.push("release"); lock.dispatchEvent(new Event("release")); };
        return lock;
      },
    } });
  });
  const { phone } = await paired(context);
  const toggle = phone.locator(".menu-wake");
  await phone.locator(".menu-button").click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect.poll(() => phone.evaluate(() => window.wakeCalls)).toEqual(["screen"]);
  await phone.reload();
  await expect.poll(() => phone.evaluate(() => window.wakeCalls)).toEqual(["screen"]);
  await phone.locator(".menu-button").click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect.poll(() => phone.evaluate(() => window.wakeCalls)).toEqual(["screen", "release"]);
});

test("lets the screen go after 20 minutes with nothing done, and holds it again on a touch", async ({ context }) => {
  await context.addInitScript(() => {
    window.wakeCalls = [];
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: {
      request: async type => {
        window.wakeCalls.push(type);
        const lock = new EventTarget();
        lock.release = async () => { window.wakeCalls.push("release"); lock.dispatchEvent(new Event("release")); };
        return lock;
      },
    } });
  });
  const { phone } = await paired(context);
  await phone.clock.install();
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-wake").click();
  const calls = () => phone.evaluate(() => window.wakeCalls);
  await expect.poll(calls).toEqual(["screen"]);
  await phone.clock.fastForward("19:00");
  // A touch starts the 20 minutes again.
  await phone.locator(".title").tap();
  await phone.clock.fastForward("19:00");
  expect(await calls()).toEqual(["screen"]);
  await phone.clock.fastForward("01:30");
  await expect.poll(calls).toEqual(["screen", "release"]);
  // Still on in the menu: only let go until the page is used again.
  await phone.locator(".menu-button").click();
  await expect(phone.locator(".menu-wake")).toHaveAttribute("aria-checked", "true");
  await expect.poll(calls).toEqual(["screen", "release", "screen"]);
});

test("buzzes when a session starts needing you, and can be switched off from the menu", async ({ context }) => {
  await context.addInitScript(() => {
    window.buzzes = [];
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: pattern => { window.buzzes.push(pattern); return true; } });
  });
  const { desk, phone } = await paired(context, LIVE);
  const list = (states, pending = []) => desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }), [
    sessionRow("session-1", "parser-work", states[0], { pending: pending.includes("session-1") }),
    sessionRow("session-2", "docs", states[1], { pending: pending.includes("session-2") }),
  ]);
  const buzzes = () => phone.evaluate(() => window.buzzes);
  expect(await buzzes(), "nothing new needed you on connecting").toEqual([]);

  await list(["waiting", "processing"]);
  await expect.poll(buzzes).toEqual([[200, 100, 200]]);
  // Still waiting, or asking now instead: the same need, no second buzz.
  await list(["attention", "processing"], ["session-1"]);
  await phone.waitForTimeout(300);
  expect(await buzzes()).toHaveLength(1);

  const toggle = phone.locator(".menu-buzz");
  await phone.locator(".menu-button").click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await phone.waitForTimeout(2100);
  await list(["attention", "waiting"], ["session-1"]);
  await phone.waitForTimeout(300);
  expect(await buzzes(), "switched off").toHaveLength(1);

  await phone.reload();
  await phone.locator(".menu-button").click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
});

test("marks the sessions that started needing you since you last looked, buzz or not", async ({ context }) => {
  // An iPhone, say: no vibrate, but the marks still show.
  await context.addInitScript(() => { delete Navigator.prototype.vibrate; });
  const session = (id, name, st, pending = false) => sessionRow(id, name, st, { pending });
  const { desk, phone } = await paired(context, [session("session-1", "parser-work", "idle"), session("session-2", "docs", "waiting")]);
  const list = (states, pending = []) => desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }), [
    session("session-1", "parser-work", states[0], pending.includes("session-1")),
    session("session-2", "docs", states[1], pending.includes("session-2")),
  ]);
  const row = name => phone.locator(".session-list li", { hasText: name });
  const menuSessions = phone.locator(".menu-sessions");
  await expect(row("docs"), "already waiting when the page connected: not new").toHaveAttribute("data-unseen", "0");

  await list(["waiting", "waiting"]);
  await expect(row("parser-work")).toHaveAttribute("data-unseen", "1");
  await expect(row("parser-work").locator(".badge-new")).toHaveText("new");
  await expect(row("docs")).toHaveAttribute("data-unseen", "0");

  // Opening it is seeing it, with nothing new from the app needed to clear the row.
  await openFirst(phone, desk);
  await phone.locator(".back").click();
  await expect(row("parser-work")).toHaveAttribute("data-unseen", "0");
  await expect(row("parser-work").locator(".badge-new")).toHaveCount(0);
  await openFirst(phone, desk);
  await expect(phone.locator(".menu-button")).not.toHaveAttribute("data-unseen", "1");
  await expect(menuSessions).toHaveText("Sessions");

  // The open session asking now: you're looking at it, so it isn't marked. Another is, and the
  // menu says so from inside the session.
  await list(["processing", "processing"]);
  await list(["attention", "processing"], ["session-1"]);
  await expect(phone.locator(".menu-button")).not.toHaveAttribute("data-unseen", "1");
  await list(["attention", "waiting"], ["session-1"]);
  await expect(phone.locator(".menu-button")).toHaveAttribute("data-unseen", "1");
  await phone.locator(".menu-button").click();
  await expect(menuSessions).toHaveText("Sessions (1 new)");
  await menuSessions.click();
  await expect(phone.locator(".screen-list")).toBeVisible();
  await expect(row("parser-work")).toHaveAttribute("data-unseen", "0");
  await expect(row("docs")).toHaveAttribute("data-unseen", "1");
  await expect(phone.locator(".menu-button"), "the rows show it on the list").not.toHaveAttribute("data-unseen", "1");

  // A session that's gone from the list takes its mark with it.
  await desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }), [sessionRow("session-1", "parser-work", "idle")]);
  await expect(phone.locator(".session-list li")).toHaveCount(1);
  await openFirst(phone, desk);
  await phone.locator(".menu-button").click();
  await expect(menuSessions).toHaveText("Sessions");
});

test("marks the open session when it needs you while the page is off screen", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  const setVisible = v => phone.evaluate(visible => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (visible ? "visible" : "hidden") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, v);
  await setVisible(false);
  await desk.evaluate(s => window.desk.send({ type: "sessions", sessions: s }), [sessionRow("session-1", "parser-work", "waiting")]);
  await expect.poll(() => phone.evaluate(() => document.querySelector(".session-list li")?.dataset.unseen)).toBe("1");
  // Back on screen, still in that session: now it's seen.
  await setVisible(true);
  await phone.locator(".back").click();
  await expect(phone.locator(".session-list li", { hasText: "parser-work" })).toHaveAttribute("data-unseen", "0");
});

test("has no buzz option where the browser can't vibrate", async ({ context }) => {
  await context.addInitScript(() => { delete Navigator.prototype.vibrate; });
  const { phone } = await paired(context);
  await phone.locator(".menu-button").click();
  await expect(phone.locator(".menu-wake")).toBeAttached();
  await expect(phone.locator(".menu-buzz")).toBeHidden();
});

test("disconnects from the menu, forgets the pairing, and closes itself", async ({ context }) => {
  await context.addInitScript(() => { window.close = () => { window.closeCalls = (window.closeCalls ?? 0) + 1; }; });
  const { desk, phone } = await paired(context);
  await phone.locator(".menu-button").click();
  await phone.locator(".menu-disconnect").click();
  await expect.poll(() => lastOfType(desk, "disconnect")).toBeDefined();
  await expect(phone.locator(".screen-left")).toBeVisible();
  await expect(phone.locator(".screen-left")).toContainText("scan the code");
  await expect(phone.locator(".left-closing")).toContainText(/close in \d seconds?/);
  await expect.poll(() => phone.evaluate(() => window.closeCalls), { timeout: 8000 }).toBe(1);
  await expect(phone.locator(".left-closing")).toHaveText("You can close this page now.");
  // Opened again without the code's link, it asks for a scan rather than looking for the app.
  await phone.goto("/index.html");
  await expect(phone.locator(".screen-unpaired")).toBeVisible();
});

test("shows Claude's bold, code and code blocks, and nothing else as markup", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await desk.evaluate(text => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
    entries: [{ kind: "turn", index: 0, prompt: "Check it", items: [{ kind: "text", text }] }] }),
  "Run **npm test** then `git status`, not <b>this</b>.\n```sh\nnpm ci\nnpm test\n```\nDone.");
  const reply = phone.locator(".chat .claude").first();
  await expect(reply.locator("strong")).toHaveText("npm test");
  await expect(reply.locator(":scope > code")).toHaveText("git status");
  await expect(reply.locator("pre.code-block")).toHaveText("npm ci\nnpm test");
  await expect(reply).toContainText("not <b>this</b>.");
  await expect(reply.locator("b")).toHaveCount(0);
});

test("shows bold that holds code, and leaves asterisks inside code alone", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await desk.evaluate(text => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
    entries: [{ kind: "turn", index: 0, prompt: "Check it", items: [{ kind: "text", text }] }] }),
  "**Edit `src/app.js` first**, then run `a ** b` and `**not bold**`.");
  const reply = phone.locator(".chat .claude").first();
  const strong = reply.locator("strong");
  await expect(strong).toHaveCount(1);
  await expect(strong).toHaveText("Edit src/app.js first");
  await expect(strong.locator("code")).toHaveText("src/app.js");
  await expect(reply.locator(":scope > code")).toHaveText(["a ** b", "**not bold**"]);
});

/** Shows `text` as Claude's reply in the open session, and returns the reply. */
async function reply(context, text) {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await desk.evaluate(t => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
    entries: [{ kind: "turn", index: 0, prompt: "Check it", items: [{ kind: "text", text: t }] }] }), text);
  return { phone, reply: phone.locator(".chat .claude").first() };
}

test("shows a Markdown table as a table, with the text around it", async ({ context }) => {
  const { reply: r } = await reply(context, [
    "Timings, **before and after**:",
    "",
    "| View | Before | After |",
    "|---|---:|:---:|",
    "| On the pad (9 readings each, mean) | 3.9 ms | **3.4 ms** |",
    "| On the moon looking at the planet (18 readings each, median) | 3.0 ms | `3.0 ms` |",
    "",
    "Both are within noise.",
  ].join("\n"));
  const table = r.locator(".table-wrap table");
  await expect(table).toHaveCount(1);
  await expect(table.locator("thead th")).toHaveText(["View", "Before", "After"]);
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await expect(table.locator("tbody tr").first().locator("td")).toHaveText(["On the pad (9 readings each, mean)", "3.9 ms", "3.4 ms"]);
  // Bold and code inside cells, and each column's alignment from its divider.
  await expect(table.locator("tbody tr").first().locator("td strong")).toHaveText("3.4 ms");
  await expect(table.locator("tbody tr").nth(1).locator("td code")).toHaveText("3.0 ms");
  expect(await table.locator("thead th").evaluateAll(ths => ths.map(th => getComputedStyle(th).textAlign)))
    .toEqual(["left", "right", "center"]);
  // The text either side stays, without the table's pipes.
  await expect(r.locator("strong").first()).toHaveText("before and after");
  await expect(r).toContainText("Both are within noise.");
  expect(await r.evaluate(e => e.textContent.includes("|---"))).toBe(false);
});

test("shows an escaped pipe in a table cell as a pipe, not a new column", async ({ context }) => {
  const { reply: r } = await reply(context, "| Flag | Means |\n|---|---|\n| `a \\| b` | either one |\n| -v | verbose |");
  const rows = r.locator("table tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.first().locator("td")).toHaveText(["a | b", "either one"]);
  await expect(rows.nth(1).locator("td")).toHaveText(["-v", "verbose"]);
});

test("leaves pipes alone when they aren't a table", async ({ context }) => {
  const { reply: r } = await reply(context, "Run `a | b`, or pick one | two.\n| not | a table |\nno divider line here");
  await expect(r.locator("table")).toHaveCount(0);
  await expect(r).toContainText("pick one | two.");
  await expect(r).toContainText("| not | a table |");
});

test("scrolls a table wider than the screen on its own, not the page", async ({ context }) => {
  const wide = Array.from({ length: 12 }, (_, n) => `Column number ${n}`);
  const { phone, reply: r } = await reply(context, [
    `| ${wide.join(" | ")} |`,
    `|${wide.map(() => "---").join("|")}|`,
    `| ${wide.map((_, n) => `value ${n}`).join(" | ")} |`,
  ].join("\n"));
  const wrap = r.locator(".table-wrap");
  await expect(wrap.locator("th")).toHaveCount(12);
  expect(await wrap.evaluate(w => w.scrollWidth > w.clientWidth), "the table scrolls within its box").toBe(true);
  expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the page doesn't").toBe(true);
  // A word stays whole in its cell.
  expect(await wrap.locator("th").first().evaluate(th => th.getClientRects().length)).toBe(1);
});

test("makes the text smaller or larger from the menu, and remembers it", async ({ context }) => {
  const { phone } = await paired(context);
  const fontSize = () => phone.evaluate(() => getComputedStyle(document.documentElement).fontSize);
  await phone.locator(".menu-button").click();
  await phone.locator(".size-down").click();
  await phone.locator(".size-down").click();
  await expect(phone.locator(".menu")).toBeVisible();
  await expect(phone.locator(".size-value")).toHaveText("80%");
  expect(await fontSize()).toBe("12.8px");
  await phone.reload();
  await expect(phone.locator(".status")).toHaveText("Connected");
  expect(await fontSize()).toBe("12.8px");
  await phone.locator(".menu-button").click();
  for (let i = 0; i < 6; i++) await phone.locator(".size-down").click({ force: true });
  await expect(phone.locator(".size-value")).toHaveText("50%");
  await expect(phone.locator(".size-down")).toBeDisabled();
});

test("grows the prompt box as you type, up to a limit", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  const input = phone.locator(".prompt-input");
  const height = async () => (await input.boundingBox()).height;
  const start = await height();
  await input.fill(Array.from({ length: 6 }, (_, n) => `line ${n}`).join("\n"));
  const grown = await height();
  expect(grown).toBeGreaterThan(start * 1.5);
  await input.fill(Array.from({ length: 80 }, (_, n) => `line ${n}`).join("\n"));
  expect(await height()).toBeLessThanOrEqual(phone.viewportSize().height * 0.4 + 1);
  await phone.locator(".send").click();
  await expect.poll(height).toBeLessThan(start + 1);
});

test("says how long ago an earlier reply came as soon as the session opens", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  // The fake desk answers with its fixture conversation, whose transcript was last written long ago.
  await phone.locator(".session-list li", { hasText: "parser-work" }).click();
  await expect(phone.locator(".chat .claude").first()).toBeVisible();
  // Within a second or so, not ten: opening a session isn't typing.
  await expect(phone.locator(".since")).toBeVisible({ timeout: 1500 });
  await expect(phone.locator(".since")).toHaveText(/^Last response from Claude over \d+ hours ago$/);

});

test("leaves room between the end of the chat and the prompt box", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await desk.evaluate(() => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now() - 60_000,
    entries: Array.from({ length: 30 }, (_, n) => ({ kind: "turn", index: n, prompt: `Prompt ${n}`, items: [{ kind: "text", text: "Done." }] })) }));
  await expect(phone.locator(".since")).toBeVisible();
  await phone.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const since = await phone.locator(".since").boundingBox();
  const footer = await phone.locator(".bottom").boundingBox();
  expect(footer.y - (since.y + since.height), "space above the footer").toBeGreaterThanOrEqual(16);
});

test("keeps the prompt box above the phone's keyboard, where the keyboard covers the page", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await desk.evaluate(() => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
    entries: Array.from({ length: 30 }, (_, n) => ({ kind: "turn", index: n, prompt: `Prompt ${n}`, items: [{ kind: "text", text: "Done." }] })) }));
  // Android's Chrome is asked to shrink the page for the keyboard instead.
  expect(await phone.locator("meta[name=viewport]").getAttribute("content")).toContain("interactive-widget=resizes-content");
  const footerBottom = async () => { const b = await phone.locator(".bottom").boundingBox(); return b.y + b.height; };
  const height = phone.viewportSize().height;
  expect(Math.abs((await footerBottom()) - height), "at the bottom with no keyboard").toBeLessThan(2);
  // As an iPhone's keyboard does: the page stays its size, and only what's visible shrinks.
  const keyboard = 300;
  const setVisible = h => phone.evaluate(visible => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => visible });
    window.visualViewport.dispatchEvent(new Event("resize"));
  }, h);
  await phone.locator(".prompt-input").focus();
  await setVisible(height - keyboard);
  await expect.poll(footerBottom, { message: "the footer rides above the keyboard" }).toBeLessThanOrEqual(height - keyboard + 1);
  await expect(phone.locator(".prompt-input")).toBeInViewport();
  // The keyboard closing puts it back.
  await setVisible(height);
  await expect.poll(async () => Math.abs((await footerBottom()) - height)).toBeLessThan(2);
  // Pinch-zoomed in, what's visible shrinks with no keyboard: the footer stays where it is.
  await phone.evaluate(visible => {
    Object.defineProperty(window.visualViewport, "scale", { configurable: true, get: () => 2 });
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => visible });
    window.visualViewport.dispatchEvent(new Event("resize"));
  }, height / 2);
  await phone.waitForTimeout(200);
  expect(Math.abs((await footerBottom()) - height), "not lifted for a zoom").toBeLessThan(2);
});

test("says how long since Claude's last reply once things go quiet", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(s => { window.desk.sessions = s; }, LIVE);
  const phone = await context.newPage();
  await phone.clock.install();
  await phone.goto(phoneLink(id));
  await expect(phone.locator(".status")).toHaveText("Connected");
  await openFirst(phone, desk);
  const since = phone.locator(".since");
  const reply = text => desk.evaluate(t => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
    entries: [{ kind: "turn", index: 0, prompt: "Go", items: [{ kind: "text", text: t }] }] }), text);
  await reply("First.");
  await expect(phone.locator(".chat .claude")).toHaveText("First.");
  await expect(since).toBeHidden();
  await phone.clock.fastForward(11_000);
  await expect(since).toBeVisible();
  await expect(since).toContainText("Last response from Claude");
  await expect(since).toContainText("seconds ago");
  // Typing hides it, until 10 seconds pass without any.
  await phone.locator(".prompt-input").pressSequentially("Next");
  await expect(since).toBeHidden();
  await phone.clock.fastForward(5_000);
  await expect(since).toBeHidden();
  await phone.clock.fastForward(6_000);
  await expect(since).toBeVisible();
  // Sending hides it, and so does a new reply.
  await phone.locator(".send").click();
  await expect(since).toBeHidden();
  await phone.clock.fastForward(11_000);
  await expect(since).toBeVisible();
  await reply("Second.");
  await expect(since).toBeHidden();
});

test("dates Claude's last reply by when the app says it came, not by when it arrived here", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(s => { window.desk.sessions = s; }, LIVE);
  const phone = await context.newPage();
  await phone.clock.install();
  await phone.goto(phoneLink(id));
  await expect(phone.locator(".status")).toHaveText("Connected");
  await openFirst(phone, desk);
  const since = phone.locator(".since");
  const deskNow = () => desk.evaluate(() => Date.now());
  const reply = (text, repliedAt) => desk.evaluate(([t, at]) => window.desk.send({ type: "conversation", sessionId: "session-1",
    mtimeMs: Date.now(), lastResponseAtMs: at, entries: [{ kind: "turn", index: 0, prompt: "Go", items: [{ kind: "text", text: t }] }] }),
    [text, repliedAt]);
  // The first, though the transcript was written just now (a prompt since, say).
  await reply("First.", (await deskNow()) - 5 * 60_000);
  await expect(since).toHaveText("Last response from Claude 5 minutes ago");
  // A reply from 3 minutes before it was sent, reaching the phone 2 minutes late, as after it was asleep.
  const sentAt = await deskNow();
  await phone.clock.fastForward(2 * 60_000);
  await reply("Second.", sentAt - 3 * 60_000);
  await expect(phone.locator(".chat .claude")).toHaveText("Second.");
  await expect(since).toBeHidden();
  await phone.clock.fastForward(11_000);
  await expect(since).toHaveText("Last response from Claude 5 minutes ago");
  // A time ahead of the phone's, from a PC clock running fast, counts as now.
  await reply("Third.", (await deskNow()) + 10 * 60_000);
  await expect(phone.locator(".chat .claude")).toHaveText("Third.");
  await phone.clock.fastForward(11_000);
  await expect(since).toHaveText(/^Last response from Claude 1[12] seconds ago$/);
});

test("clears a pending prompt stored differently, and any sent before one that's arrived", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await conversation(desk, []);
  const long = "Can you make the box taller?\nIt should show more than three lines of text at once.";
  for (const text of [long, "First short one", "Second short one"]) {
    await phone.locator(".prompt-input").fill(text);
    await phone.locator(".send").click();
  }
  const ghost = phone.locator(".chat .you.ghost");
  await expect(ghost).toHaveCount(3);
  // The paste comes back with more around it: it still counts as arrived.
  await conversation(desk, [`[Pasted text]\n${long}\n[end]`]);
  await expect(ghost).toHaveCount(2);
  // The second never shows as sent, but the third does: both have arrived.
  await conversation(desk, [long, "First short one, as typed in the app", "Second short one"]);
  await expect(ghost).toHaveCount(0);
});

test("counts up how long ago a pending prompt was sent", async ({ context }) => {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(s => { window.desk.sessions = s; }, LIVE);
  const phone = await context.newPage();
  await phone.clock.install();
  await phone.goto(phoneLink(id));
  await expect(phone.locator(".status")).toHaveText("Connected");
  await openFirst(phone, desk);
  await phone.locator(".prompt-input").fill("Run the tests");
  await phone.locator(".send").click();
  const note = phone.locator(".ghost-note");
  await expect(note).toHaveText("Sent just now, waiting for Claude");
  await phone.clock.fastForward(12_000);
  await expect(note).toHaveText(/^Sent 1[23] seconds ago, waiting for Claude$/);
  await phone.clock.fastForward(60_000);
  await expect(note).toHaveText("Sent 1 minute ago, waiting for Claude");
});

test("shows today's spend against today's budget in the middle of the top bar", async ({ context }) => {
  const { desk, phone } = await paired(context);
  const usage = phone.locator(".top .usage");
  await expect(usage).toBeHidden();
  await desk.evaluate(() => window.desk.send({ type: "usage", usage: { percent: 42, dailyUsd: 12.4, level: "ok" } }));
  await expect(usage).toHaveText("42% of $12.40 today");
  const bar = await phone.locator(".top").boundingBox();
  const box = await usage.boundingBox();
  expect(Math.abs(box.x + box.width / 2 - (bar.x + bar.width / 2))).toBeLessThan(4);
  await desk.evaluate(() => window.desk.send({ type: "usage", usage: { percent: 120, dailyUsd: 12.4, level: "alert" } }));
  await expect(usage).toHaveText("120% of $12.40 today");
  await expect(usage).toHaveAttribute("data-level", "alert");
  // No budget set in the app: nothing to show.
  await desk.evaluate(() => window.desk.send({ type: "usage", usage: null }));
  await expect(usage).toBeHidden();
});

test("looks for a newer version on opening the menu, and keeps one found when the site can't be reached", async ({ context }) => {
  const { phone } = await paired(context);
  const deployed = "abc1234";
  await phone.route(/\/version\.js/, route => route.fulfill({
    contentType: "application/javascript",
    body: `export const BUILD_INFO = { version: '${deployed}', date: '2026-11-11 10:00:00' };`,
  }));
  // No other check runs in between: the menu opening is what finds it.
  await phone.locator(".menu-button").click();
  await expect(phone.locator(".menu-update")).toBeVisible();
  await phone.locator(".menu-button").click();
  await phone.unroute(/\/version\.js/);
  await phone.route(/\/version\.js/, route => route.abort());
  await phone.locator(".menu-button").click();
  await phone.waitForTimeout(300);
  await expect(phone.locator(".menu-update"), "still offered while offline").toBeVisible();
});

test("offers a newer version from the menu, and loads it", async ({ context }) => {
  const { phone } = await paired(context);
  await phone.locator(".menu-button").click();
  await expect(phone.locator(".menu-update")).toBeHidden();
  await phone.locator(".menu-button").click();
  // A deploy lands: the next check, here on coming back to the page, sees it.
  const deployed = "abc1234";
  await phone.route(/\/version\.js/, route => route.fulfill({
    contentType: "application/javascript",
    body: `export const BUILD_INFO = { version: '${deployed}', date: '2026-11-11 10:00:00' };`,
  }));
  await phone.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(phone.locator(".menu-button")).toHaveAttribute("data-update", "1");
  await phone.locator(".menu-button").click();
  const update = phone.locator(".menu-update");
  await expect(update).toHaveText("New version available: tap to update");
  const reloaded = phone.waitForEvent("load");
  await update.click();
  await reloaded;
  // The new page is that version, and reconnects on its own.
  await expect(phone.locator(".version")).toContainText("abc1234");
  await expect(phone.locator(".status")).toHaveText("Connected");
  await expect(phone.locator(".menu-button")).not.toHaveAttribute("data-update", "1");
});

test("jumps up to the start of Claude's last reply, and down to the end", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  const long = Array.from({ length: 80 }, (_, n) => `Line ${n} of the last response.`).join("\n");
  await desk.evaluate(last => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
    entries: [
      ...Array.from({ length: 20 }, (_, n) => ({ kind: "turn", index: n, prompt: `Prompt ${n}`, items: [{ kind: "text", text: "Done." }] })),
      { kind: "turn", index: 20, prompt: "Explain it", items: [
        { kind: "text", text: last }, { kind: "tools", labels: ["Read a file"] }, { kind: "text", text: "All done." },
      ] },
    ] }), long);
  const up = phone.locator(".jump-reply");
  const down = phone.locator(".jump-end");
  // The reply's first text, not its short last line.
  const start = phone.locator(".chat .claude", { hasText: "Line 0 of the last response." });
  const replyTop = () => start.evaluate(e => e.getBoundingClientRect().top);
  const headerBottom = () => phone.locator(".top").evaluate(e => e.getBoundingClientRect().bottom);

  // Up at the top, above the last response: only the way down shows. Once the reply is in, as
  // a short page counts the top as the end and the reply's arrival would scroll down.
  await expect(start).toBeVisible();
  await phone.evaluate(() => window.scrollTo(0, 0));
  await expect(down).toBeVisible();
  await expect(up).toBeHidden();
  await down.click();
  await expect(down).toBeHidden();
  // At the end, the start of that long response is off the top: the way up shows.
  await expect(up).toBeVisible();
  const footer = await phone.locator(".bottom").boundingBox();
  const box = await up.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(footer.y);
  expect(box.x).toBeGreaterThan(phone.viewportSize().width / 2);
  await up.click();
  await expect.poll(async () => Math.abs((await replyTop()) - (await headerBottom()))).toBeLessThan(20);
  await expect(up).toBeHidden();
  await expect(down).toBeVisible();
});

/** Turns numbered `from` to `to`, each a prompt and a reply long enough to fill a screen in a few. */
const turns = (from, to) => Array.from({ length: to - from + 1 }, (_, n) => ({
  kind: "turn", index: from + n, prompt: `Prompt ${from + n}`, items: [{ kind: "text", text: `Reply ${from + n}.\n${"More text. ".repeat(30)}` }],
}));
const liveWindow = (desk, from, to, hasEarlier = true) => desk.evaluate(([e, more]) =>
  window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(), entries: e, hasEarlier: more }), [turns(from, to), hasEarlier]);
const prompts = phone => phone.locator(".chat .you").allTextContents();

test("shows the live window, and earlier turns above it a page at a time", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await liveWindow(desk, 30, 34);
  await expect(phone.locator(".chat .you")).toHaveCount(5);
  const earlier = phone.locator(".chat .earlier");
  // Tapped where it is: a click would scroll it into view, reach the top, and so load the earlier
  // turns by scrolling (its own test, below) and disable the button before the click lands.
  const tap = async () => { await expect(earlier).toBeEnabled(); await earlier.dispatchEvent("click"); };
  await expect(earlier).toHaveText("Show earlier turns");
  await tap();
  await expect.poll(() => lastOfType(desk, "loadEarlier")).toMatchObject({ sessionId: "session-1", before: 30 });
  await expect(earlier).toHaveText("Loading earlier turns…");
  // Where the first turn sat before the page arrived, so the view can be checked for jumping.
  const firstLive = phone.locator(".chat .you", { hasText: "Prompt 30" });
  const before = (await firstLive.boundingBox()).y;
  await desk.evaluate(e => window.desk.send({ type: "earlier", sessionId: "session-1", before: 30, entries: e, hasEarlier: true }), turns(20, 29));
  await expect(phone.locator(".chat .you")).toHaveCount(15);
  expect((await prompts(phone))[0]).toBe("Prompt 20");
  expect(Math.abs((await firstLive.boundingBox()).y - before), "the turn being read stays put").toBeLessThan(40);
  await expect(earlier).toHaveText("Show earlier turns");
  // The start of the conversation: no more to fetch.
  await tap();
  await expect.poll(() => lastOfType(desk, "loadEarlier")).toMatchObject({ before: 20 });
  await desk.evaluate(e => window.desk.send({ type: "earlier", sessionId: "session-1", before: 20, entries: e, hasEarlier: false }), turns(15, 19));
  await expect(phone.locator(".chat .you")).toHaveCount(20);
  await expect(earlier).toHaveCount(0);
});

test("fetches earlier turns when you scroll to the top", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await liveWindow(desk, 30, 39);
  await expect(phone.locator(".chat .you")).toHaveCount(10);
  await phone.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await phone.mouse.wheel(0, -100000);
  await expect.poll(() => lastOfType(desk, "loadEarlier")).toMatchObject({ before: 30 });
});

test("rolls on, dropping the earlier turns, once you're back at the end", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await liveWindow(desk, 30, 34);
  // Tapped where it is, as in the test above: a click would scroll to the top and disable it first.
  await expect(phone.locator(".chat .earlier")).toBeEnabled();
  await phone.locator(".chat .earlier").dispatchEvent("click");
  await expect.poll(() => lastOfType(desk, "loadEarlier")).toBeDefined();
  await desk.evaluate(e => window.desk.send({ type: "earlier", sessionId: "session-1", before: 30, entries: e, hasEarlier: true }), turns(20, 29));
  await expect(phone.locator(".chat .you")).toHaveCount(15);
  // Back at the end, a new turn moves the window on: just the window again.
  await phone.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await liveWindow(desk, 31, 35);
  await expect(phone.locator(".chat .you")).toHaveCount(5);
  expect((await prompts(phone))[0]).toBe("Prompt 31");
  await expect(phone.locator(".chat .earlier")).toHaveText("Show earlier turns");
});

test("keeps what you're reading while scrolled up, even as the window moves on", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await liveWindow(desk, 30, 39);
  // Scrolled up only once they're shown: a scroll before then is undone when they arrive.
  await expect(phone.locator(".chat .you")).toHaveCount(10);
  await phone.evaluate(() => window.scrollTo(0, 0));
  await liveWindow(desk, 32, 41);
  // Turns 30 and 31 left the window but stay above it, so nothing vanishes mid-read.
  await expect(phone.locator(".chat .you").last()).toHaveText("Prompt 41");
  const shown = await prompts(phone);
  expect(shown[0]).toBe("Prompt 30");
  expect(shown.at(-1)).toBe("Prompt 41");
  expect(shown).toHaveLength(12);
});

test("clears a pending prompt sent twice in a row, though the window moves on", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await desk.evaluate(e => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(), hasEarlier: true, entries: e }),
    [{ kind: "turn", index: 8, prompt: "continue", items: [] }, { kind: "turn", index: 9, prompt: "continue", items: [] }]);
  await phone.locator(".prompt-input").fill("continue");
  await phone.locator(".send").click();
  await expect(phone.locator(".chat .you.ghost")).toHaveCount(1);
  // The window drops turn 8 as turn 10 arrives: the same number of "continue"s, but a new one.
  await desk.evaluate(e => window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: Date.now(), hasEarlier: true, entries: e }),
    [{ kind: "turn", index: 9, prompt: "continue", items: [] }, { kind: "turn", index: 10, prompt: "continue", items: [] }]);
  await expect(phone.locator(".chat .you.ghost")).toHaveCount(0);
});

// ---- Conversation deltas ------------------------------------------------------

const deltaTurns = (from, to, reply = n => `Reply ${n}.`) => Array.from({ length: to - from + 1 }, (_, n) => ({
  kind: "turn", index: from + n, prompt: `Prompt ${from + n}`, items: [{ kind: "text", text: reply(from + n) }],
}));
const fullConversation = (desk, mtimeMs, entries) => desk.evaluate(([t, e]) =>
  window.desk.send({ type: "conversation", sessionId: "session-1", mtimeMs: t, entries: e, hasEarlier: false }), [mtimeMs, entries]);
const deltaMessage = (desk, d) => desk.evaluate(x => window.desk.send({ type: "conversationDelta", sessionId: "session-1", ...x }), d);
const chatText = phone => phone.locator(".chat").innerText();
const openAsks = async desk => (await deskReceived(desk)).filter(m => m.type === "openSession").length;

test("a conversation delta renders the same chat as the equivalent full message", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  const grown = n => (n === 3 ? "Reply 3, now longer." : `Reply ${n}.`);
  await fullConversation(desk, 1000, deltaTurns(1, 3));
  await expect(phone.locator(".chat .you")).toHaveCount(3);
  await deltaMessage(desk, { baseMtimeMs: 1000, mtimeMs: 2000, first: 1, from: 3, entries: deltaTurns(3, 4, grown), hasEarlier: false });
  await expect(phone.locator(".chat .you")).toHaveCount(4);
  const viaDelta = await chatText(phone);
  await fullConversation(desk, 3000, deltaTurns(1, 4, grown));
  await expect.poll(() => chatText(phone)).toBe(viaDelta);
  expect(viaDelta).toContain("Reply 3, now longer.");
});

test("a delta that doesn't fit the held conversation is ignored and a full one is asked for", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await fullConversation(desk, 1000, deltaTurns(1, 2));
  await expect(phone.locator(".chat .you")).toHaveCount(2);
  const before = await openAsks(desk);
  await deltaMessage(desk, { baseMtimeMs: 999, mtimeMs: 2000, first: 1, from: 3, entries: deltaTurns(3, 3), hasEarlier: false });
  await expect.poll(() => openAsks(desk)).toBe(before + 1);
  // The fake app answers with its own fixture conversation; the unfitting delta's turn is never shown.
  await expect(phone.locator(".chat .you")).toHaveCount(1);
  await expect(phone.locator(".chat")).not.toContainText("Prompt 3");
});

test("a delta after the session was closed and reopened is not applied to the old window", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await fullConversation(desk, 1000, deltaTurns(1, 2));
  await expect(phone.locator(".chat .you")).toHaveCount(2);
  await phone.locator(".back").click();
  await phone.locator(".session-list li", { hasText: "parser-work" }).click();
  await expect.poll(() => openAsks(desk)).toBe(2);
  await deltaMessage(desk, { baseMtimeMs: 1000, mtimeMs: 2000, first: 1, from: 3, entries: deltaTurns(3, 3), hasEarlier: false });
  await expect.poll(() => openAsks(desk)).toBe(3);
});

test("a late delta for a session that isn't open is ignored", async ({ context }) => {
  const both = [sessionRow("session-1", "parser-work", "idle"), sessionRow("session-2", "docs", "idle")];
  const { desk, phone } = await paired(context, both);
  await openFirst(phone, desk);
  await phone.locator(".back").click();
  await phone.locator(".session-list li", { hasText: "docs" }).click();
  await expect.poll(() => openAsks(desk)).toBe(2);
  await desk.evaluate(e => window.desk.send({ type: "conversation", sessionId: "session-2", mtimeMs: 500, entries: e, hasEarlier: false }), deltaTurns(1, 2));
  await expect(phone.locator(".chat .you")).toHaveCount(2);
  const shown = await chatText(phone);
  await deltaMessage(desk, { sessionId: "session-1", baseMtimeMs: 500, mtimeMs: 600, first: 1, from: 3, entries: deltaTurns(3, 3), hasEarlier: false });
  await phone.evaluate(() => new Promise(r => setTimeout(r, 300)));
  expect(await openAsks(desk)).toBe(2);
  expect(await chatText(phone)).toBe(shown);
});

test("unfitting deltas ask for a whole conversation once until one arrives", async ({ context }) => {
  const { desk, phone } = await paired(context, LIVE);
  await openFirst(phone, desk);
  await fullConversation(desk, 1000, deltaTurns(1, 2));
  await expect(phone.locator(".chat .you")).toHaveCount(2);
  const before = await openAsks(desk);
  await desk.evaluate(d => { window.desk.send(d); window.desk.send(d); }, {
    type: "conversationDelta", sessionId: "session-1", baseMtimeMs: 999, mtimeMs: 2000, first: 1, from: 3, entries: deltaTurns(3, 3), hasEarlier: false,
  });
  await expect.poll(() => openAsks(desk)).toBe(before + 1);
  await phone.evaluate(() => new Promise(r => setTimeout(r, 300)));
  expect(await openAsks(desk)).toBe(before + 1);
});
