import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { deskId, deskReceived, openDesk, openPhone, phoneLink, routePeerjs, watchCsp, cspViolations } from "./helpers.js";

test.beforeEach(async ({ context }) => {
  await routePeerjs(context);
  await watchCsp(context);
});
// The page runs under its Content Security Policy throughout, with nothing it needs refused.
test.afterEach(async ({ context }) => { expect(await cspViolations(context)).toEqual([]); });

const fixture = JSON.parse(readFileSync("test/fixtures/image_refs.json", "utf8"));

const SESSIONS = [{
  id: "session-1", name: "parser-work", state: "idle", live: true, canType: true, pending: false,
  canResume: false, detail: "", status: "idle", awaiting: false, group: "Idle", groupKey: "idle",
}];

/** Pairs a phone with a desk whose welcome carries `features`, and opens the session; `clock`
 *  gives the phone a test clock first. */
async function open(context, features, { clock = false } = {}) {
  const id = deskId();
  const desk = await openDesk(context, id);
  await desk.evaluate(([s, f]) => { window.desk.sessions = s; window.desk.features = f; }, [SESSIONS, features]);
  let phone;
  if (clock) {
    phone = await context.newPage();
    await phone.clock.install();
    await phone.goto(phoneLink(id));
  } else {
    phone = await openPhone(context, id);
  }
  await expect(phone.locator(".status")).toHaveText("Connected");
  await phone.locator(".session-list li", { hasText: "parser-work" }).click();
  await expect(phone.locator(".screen-chat")).toBeVisible();
  return { desk, phone };
}

const WIN = "C:\\a b\\before.PNG";
const TEXT = `Look at \`shots/after.png\` and [the before shot](<${WIN}>), not \`notes.txt\`.`;

const show = (desk, prompt, text) => desk.evaluate(([p, t]) => window.desk.send({
  type: "conversation", sessionId: "session-1", mtimeMs: Date.now(),
  entries: [{ kind: "turn", index: 7, prompt: p, items: [{ kind: "text", text: t }] }],
}), [prompt, text]);

test("formatText finds the same references as the app, for every fixture case", async ({ page }) => {
  await page.goto("/index.html");
  const found = await page.evaluate(async cases => {
    const { formatText } = await import("/format.js");
    return cases.map(c => {
      const box = document.createElement("div");
      box.append(...formatText(c.text, { images: true, plainPaths: true }));
      return {
        refs: [...box.querySelectorAll("button.image-ref")].map(b => b.dataset.ref),
        drawnAsCode: [...box.querySelectorAll("pre")].map(p => p.textContent).join(" "),
      };
    });
  }, fixture.cases);
  // A reference the app finds inside something the page draws as a code block (an indented fence)
  // can't be a button there, so it's the one thing allowed to be missing.
  fixture.cases.forEach((c, i) => {
    const expected = c.refs.filter(r => !found[i].drawnAsCode.includes(r));
    expect(found[i].refs, c.text).toEqual(expected);
  });
});

test("formatText leaves the text exactly as it was without images", async ({ page }) => {
  await page.goto("/index.html");
  const html = await page.evaluate(async text => {
    const { formatText } = await import("/format.js");
    const html = images => {
      const box = document.createElement("div");
      box.append(...formatText(text, images));
      return box.innerHTML;
    };
    return { plain: html(), off: html({ images: false }), on: html({ images: true }) };
  }, TEXT);
  expect(html.plain).toBe(html.off);
  expect(html.off).not.toContain("<button");
  expect(html.off).toContain(`[the before shot](&lt;${WIN}&gt;)`);
  expect(html.on).toContain("<button");
});

test("shows references as buttons, marked with their turn, when the app allows images", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await show(desk, "Show me `typed.png` and [this](x.png)", TEXT);
  const reply = phone.locator(".chat .claude");
  await expect(reply).toHaveAttribute("data-turn", "7");
  const refs = reply.locator("button.image-ref");
  await expect(refs).toHaveCount(2);
  await expect(refs.nth(0)).toHaveAttribute("data-ref", "shots/after.png");
  await expect(refs.nth(0).locator("code")).toHaveText("shots/after.png");
  await expect(refs.nth(1)).toHaveAttribute("data-ref", WIN);
  await expect(refs.nth(1)).toHaveText("the before shot");
  await expect(reply.locator("code", { hasText: "notes.txt" })).toHaveCount(1);
  // What the person typed gets none.
  await expect(phone.locator(".chat .you")).toHaveText("Show me `typed.png` and [this](x.png)");
  await expect(phone.locator(".chat .you button")).toHaveCount(0);
});

test("shows no buttons when the app doesn't allow images", async ({ context }) => {
  const { desk, phone } = await open(context, []);
  await show(desk, "Check", TEXT);
  const reply = phone.locator(".chat .claude");
  await expect(reply).toHaveAttribute("data-turn", "7");
  await expect(reply.locator("code")).toHaveCount(2);
  await expect(phone.locator(".image-ref")).toHaveCount(0);
});

test("a features message adds or removes the buttons in the open chat", async ({ context }) => {
  const { desk, phone } = await open(context, []);
  await show(desk, "Check", TEXT);
  await expect(phone.locator(".chat .claude")).toBeVisible();
  await expect(phone.locator(".image-ref")).toHaveCount(0);
  await desk.evaluate(() => window.desk.send({ type: "features", features: ["images"] }));
  await expect(phone.locator(".image-ref")).toHaveCount(2);
  await desk.evaluate(() => window.desk.send({ type: "features", features: [] }));
  await expect(phone.locator(".image-ref")).toHaveCount(0);
  await expect(phone.locator(".chat .claude code")).toHaveCount(2);
});

const PLAIN = "C:\\shots\\menu-800x600.png";
const PLAIN_TEXT = `At 800×600 it scrolls: ${PLAIN}. And \`shots/after.png\`.`;

test("a plain path is a button only for an app that names plainPaths", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await show(desk, "Check", PLAIN_TEXT);
  const reply = phone.locator(".chat .claude");
  await expect(reply.locator("button.image-ref")).toHaveCount(1);
  await expect(reply.locator("button.image-ref")).toHaveAttribute("data-ref", "shots/after.png");
  await expect(reply).toContainText(`scrolls: ${PLAIN}. And`);

  await desk.evaluate(() => window.desk.send({ type: "features", features: ["images", "plainPaths"] }));
  const plain = reply.locator("button.image-ref", { hasText: PLAIN });
  await expect(plain).toHaveAttribute("data-ref", PLAIN);
  // The full stop after it stays text, and nothing else is lost.
  await expect(reply).toHaveText(`At 800×600 it scrolls: ${PLAIN}. And shots/after.png.`);
  await expect(reply.locator("button.image-ref")).toHaveCount(2);

  // plainPaths means nothing without images.
  await desk.evaluate(() => window.desk.send({ type: "features", features: ["plainPaths"] }));
  await expect(phone.locator(".image-ref")).toHaveCount(0);
  await expect(reply).toHaveText(`At 800×600 it scrolls: ${PLAIN}. And shots/after.png.`);
});

test("tapping a plain path asks the app for it as written", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "plainPaths", "something-newer"]);
  await show(desk, "Check", PLAIN_TEXT);
  await phone.locator(".image-ref", { hasText: PLAIN }).click();
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("menu-800x600.png");
  await expect.poll(async () => (await deskReceived(desk)).find(m => m.type === "openImage")?.ref).toBe(PLAIN);
});

test("a long plain path wraps inside a phone-width chat", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "plainPaths"]);
  await phone.setViewportSize({ width: 360, height: 640 });
  const long = "C:\\Users\\someone\\AppData\\Local\\Temp\\a-long-folder-name\\another-long-folder-name\\shot.png";
  await show(desk, "Check", `Saved: ${long}`);
  await expect(phone.locator(".image-ref")).toHaveAttribute("data-ref", long);
  const widths = await phone.evaluate(() => ({ page: document.documentElement.scrollWidth, view: window.innerWidth }));
  expect(widths.page).toBeLessThanOrEqual(widths.view);
  // Its wrapped lines start at the left, like the text around it, not centred as in a button.
  const align = await phone.locator(".image-ref").evaluate(b => getComputedStyle(b).textAlign);
  expect(["start", "left"]).toContain(align);
});

test("a fenced block never gets a button", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await show(desk, "Check", "Here:\n```\n`inside.png` [a](b.png)\n```\nand `outside.png`");
  const reply = phone.locator(".chat .claude");
  await expect(reply.locator("button.image-ref")).toHaveText("outside.png");
  await expect(reply.locator(".code-block")).toHaveText("`inside.png` [a](b.png)");
});

/**
 * Opens the viewer on a generated `w`×`h` PNG and waits for it to load; returns the stage's box.
 * The PNG is made in the page, so no file on disk is needed.
 */
async function viewImage(page, w = 400, h = 200) {
  await page.evaluate(async ([w, h]) => {
    const viewer = await import("/viewer.js");
    window.viewer = viewer;
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext("2d");
    g.fillStyle = "#3a6"; g.fillRect(0, 0, w, h);
    g.fillStyle = "#a36"; g.fillRect(0, 0, w / 2, h / 2);
    const blob = await new Promise(done => canvas.toBlob(done, "image/png"));
    viewer.openViewer("shot.png");
    viewer.viewerShow(blob);
  }, [w, h]);
  await expect(page.locator(".image-viewer .viewer-stage img")).toBeVisible();
  await page.waitForFunction(() => {
    const img = document.querySelector(".image-viewer img");
    return img.complete && img.naturalWidth > 0;
  });
  return page.locator(".viewer-stage").boundingBox();
}

/** The image's scale and translation, read back from its CSS transform. */
const transform = page => page.evaluate(() => {
  const m = new DOMMatrixReadOnly(getComputedStyle(document.querySelector(".image-viewer img")).transform);
  return { scale: m.a, x: m.e, y: m.f };
});

/** Dispatches a pointer event on the stage, as a touch at viewport point `x`,`y`. */
const pointer = (page, type, id, x, y) => page.evaluate(([type, id, x, y]) => {
  document.querySelector(".viewer-stage").dispatchEvent(new PointerEvent(type, {
    pointerId: id, pointerType: "touch", isPrimary: id === 1, clientX: x, clientY: y, bubbles: true, cancelable: true,
  }));
}, [type, id, x, y]);

async function tap(page, x, y) {
  await pointer(page, "pointerdown", 1, x, y);
  await pointer(page, "pointerup", 1, x, y);
}

/** Two fingers start `from` px either side of the stage's centre and spread to `to` px. */
async function pinch(page, box, from, to) {
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await pointer(page, "pointerdown", 1, cx - from, cy);
  await pointer(page, "pointerdown", 2, cx + from, cy);
  for (let step = 1; step <= 4; step++) {
    const d = from + (to - from) * step / 4;
    await pointer(page, "pointermove", 1, cx - d, cy);
    await pointer(page, "pointermove", 2, cx + d, cy);
  }
  await pointer(page, "pointerup", 1, cx - to, cy);
  await pointer(page, "pointerup", 2, cx + to, cy);
}

/** The drawn picture's box on screen: the part of the fitted `<img>` the image itself fills. */
const picture = page => page.evaluate(() => {
  const img = document.querySelector(".image-viewer img");
  const box = img.getBoundingClientRect();
  const fit = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
  const w = img.naturalWidth * fit, h = img.naturalHeight * fit;
  return { left: box.left + (box.width - w) / 2, top: box.top + (box.height - h) / 2, width: w, height: h };
});

test("the viewer shows an image fitted inside the screen", async ({ page }) => {
  await page.goto("/index.html");
  await viewImage(page, 1600, 800);
  await expect(page.locator(".image-viewer .viewer-title")).toHaveText("shot.png");
  await expect(page.locator(".image-viewer .viewer-status")).toBeHidden();
  expect((await transform(page)).scale).toBe(1);
  const pic = await picture(page);
  const [vw, vh] = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
  expect(pic.left).toBeGreaterThanOrEqual(-0.5);
  expect(pic.top).toBeGreaterThanOrEqual(-0.5);
  expect(pic.left + pic.width).toBeLessThanOrEqual(vw + 0.5);
  expect(pic.top + pic.height).toBeLessThanOrEqual(vh + 0.5);
  // Fitted, so a wide image fills the width of a portrait screen.
  expect(pic.width).toBeCloseTo(vw, 0);
});

test("the viewer shows its loading progress, and an error with an action", async ({ page }) => {
  await page.goto("/index.html");
  await page.evaluate(async () => {
    window.viewer = await import("/viewer.js");
    window.viewer.openViewer("big.png");
  });
  const status = page.locator(".image-viewer .viewer-status");
  await expect(status).toHaveText("Loading…");
  await page.evaluate(() => window.viewer.viewerProgress(0.426));
  await expect(status).toHaveText("Loading… 43%");
  await page.evaluate(() => window.viewer.viewerError("The image is too big.", {
    label: "Open on the computer", disabledReason: "The computer is locked.", onPress() { window.pressed = true; },
  }));
  await expect(status).toHaveText("The image is too big.");
  const actions = page.locator(".image-viewer .viewer-actions");
  const action = actions.locator("button");
  await expect(action).toHaveText("Open on the computer");
  await expect(action).toBeDisabled();
  await expect(actions).toContainText("The computer is locked.");
  await page.evaluate(() => window.viewer.viewerError("Try again?", { label: "Retry", onPress() { window.pressed = true; } }));
  await expect(action).toBeEnabled();
  await expect(actions).not.toContainText("locked");
  await action.click();
  expect(await page.evaluate(() => window.pressed)).toBe(true);
  await page.evaluate(() => window.viewer.viewerError("Gone."));
  await expect(status).toHaveText("Gone.");
  await expect(actions.locator("button")).toHaveCount(0);
});

test("a double tap zooms to 2.5× at the tap, and another fits again", async ({ page }) => {
  await page.goto("/index.html");
  const box = await viewImage(page);
  const x = box.x + box.width * 0.75, y = box.y + box.height / 2;
  const before = await picture(page);
  // Where the tap lands within the picture, as a fraction of it.
  const fx = (x - before.left) / before.width;
  await tap(page, x, y);
  await tap(page, x, y);
  expect((await transform(page)).scale).toBeCloseTo(2.5, 5);
  const after = await picture(page);
  expect((x - after.left) / after.width).toBeCloseTo(fx, 2);
  await tap(page, x, y);
  await tap(page, x, y);
  expect(await transform(page)).toEqual({ scale: 1, x: 0, y: 0 });
});

test("two taps far apart, or too slow, aren't a double tap", async ({ page }) => {
  await page.goto("/index.html");
  const box = await viewImage(page);
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await tap(page, cx - 100, cy);
  await tap(page, cx + 100, cy);
  expect((await transform(page)).scale).toBe(1);
  await page.waitForTimeout(350);
  await tap(page, cx + 100, cy);
  expect((await transform(page)).scale).toBe(1);
});

test("a pinch scales with the fingers, never past 8× or below fitted", async ({ page }) => {
  await page.goto("/index.html");
  const box = await viewImage(page);
  await pinch(page, box, 50, 100);
  expect((await transform(page)).scale).toBeCloseTo(2, 5);
  await pinch(page, box, 50, 2000);
  expect((await transform(page)).scale).toBe(8);
  await pinch(page, box, 150, 5);
  expect((await transform(page)).scale).toBe(1);
});

test("a drag at 2.5× moves the image but stops at its edge", async ({ page }) => {
  await page.goto("/index.html");
  const box = await viewImage(page);
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await tap(page, cx, cy);
  await tap(page, cx, cy);
  const zoomed = await picture(page);
  await pointer(page, "pointerdown", 1, cx, cy);
  await pointer(page, "pointermove", 1, cx + 40, cy);
  await pointer(page, "pointerup", 1, cx + 40, cy);
  expect((await picture(page)).left).toBeCloseTo(zoomed.left + 40, 0);
  // Far to the right: the picture's left edge stops at the stage's left edge.
  await pointer(page, "pointerdown", 1, cx, cy);
  await pointer(page, "pointermove", 1, cx + 3000, cy + 3000);
  await pointer(page, "pointerup", 1, cx + 3000, cy + 3000);
  let pic = await picture(page);
  expect(pic.left).toBeCloseTo(box.x, 0);
  // Shorter than the stage at this zoom, it stays centred top to bottom.
  expect(pic.top + pic.height / 2).toBeCloseTo(box.y + box.height / 2, 0);
  // Far to the left: its right edge stops at the stage's right edge.
  await pointer(page, "pointerdown", 1, cx, cy);
  await pointer(page, "pointermove", 1, cx - 3000, cy);
  await pointer(page, "pointerup", 1, cx - 3000, cy);
  pic = await picture(page);
  expect(pic.left + pic.width).toBeCloseTo(box.x + box.width, 0);
});

/** A chat long enough to scroll, scrolled part way down; returns the phone. */
async function scrolledChat(context) {
  const { desk, phone } = await open(context, ["images"]);
  // The desk's own conversation comes first, or it would replace this one when it lands.
  await expect(phone.locator(".chat .claude").first()).toHaveText("I'll look at the parser first.");
  await show(desk, "Check", Array.from({ length: 120 }, (_, i) => `Line ${i} of the reply, see \`shot${i}.png\`.`).join("\n\n"));
  await expect(phone.locator(".chat .claude")).toContainText("Line 0 of the reply");
  await phone.evaluate(() => window.scrollTo(0, 600));
  await phone.waitForFunction(() => window.scrollY === 600);
  return phone;
}

test("zooming and dragging in the viewer never scroll or zoom the chat behind", async ({ context }) => {
  const phone = await scrolledChat(context);
  const box = await viewImage(phone);
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  expect(await phone.evaluate(() => document.documentElement.style.overflow)).toBe("hidden");
  await pinch(phone, box, 50, 150);
  await pointer(phone, "pointerdown", 1, cx, cy);
  await pointer(phone, "pointermove", 1, cx - 200, cy - 400);
  await pointer(phone, "pointerup", 1, cx - 200, cy - 400);
  expect(await phone.evaluate(() => [window.scrollY, window.visualViewport.scale])).toEqual([600, 1]);
  await phone.locator(".viewer-close").click();
  await expect(phone.locator(".image-viewer")).toBeHidden();
  expect(await phone.evaluate(() => document.documentElement.style.overflow)).toBe("");
  expect(await phone.evaluate(() => [window.scrollY, window.visualViewport.scale])).toEqual([600, 1]);
});

test("✕ closes the viewer, frees the image and takes its back step away", async ({ context }) => {
  const phone = await scrolledChat(context);
  const startLength = await phone.evaluate(() => history.length);
  await viewImage(phone);
  const src = await phone.locator(".image-viewer img").getAttribute("src");
  expect(src).toMatch(/^blob:/);
  await phone.evaluate(() => { window.closes = 0; window.viewer.onViewerClose(() => window.closes++); });
  await phone.locator(".viewer-close").click();
  await expect(phone.locator(".image-viewer")).toBeHidden();
  expect(await phone.evaluate(() => window.closes)).toBe(1);
  expect(await phone.evaluate(u => fetch(u).then(() => "loaded", () => "revoked"), src)).toBe("revoked");
  // Back on the page's own entry, so the next back press isn't spent on the closed viewer.
  await phone.waitForFunction(() => !history.state?.viewer);
  expect(await phone.evaluate(() => history.length)).toBe(startLength + 1);
  // Opening at once after a close works the same, even before the step back has landed.
  await phone.evaluate(() => window.viewer.closeViewer());
  await viewImage(phone);
  await phone.locator(".viewer-close").click();
  await viewImage(phone);
  await phone.waitForFunction(() => history.state?.viewer === true);
  await phone.evaluate(() => history.back());
  await expect(phone.locator(".image-viewer")).toBeHidden();
  await phone.waitForFunction(() => !history.state?.viewer);
  await expect(phone.locator(".screen-chat")).toBeVisible();
  expect(await phone.evaluate(() => window.scrollY)).toBe(600);
});

test("the back button closes the viewer and stays on the chat", async ({ context }) => {
  const phone = await scrolledChat(context);
  const url = phone.url();
  await viewImage(phone);
  await phone.evaluate(() => { window.closes = 0; window.viewer.onViewerClose(() => window.closes++); });
  await phone.evaluate(() => history.back());
  await expect(phone.locator(".image-viewer")).toBeHidden();
  expect(phone.url()).toBe(url);
  await expect(phone.locator(".screen-chat")).toBeVisible();
  expect(await phone.evaluate(() => window.closes)).toBe(1);
  expect(await phone.evaluate(() => [window.scrollY, document.documentElement.style.overflow])).toEqual([600, ""]);
  // Nothing of the viewer's is left in the history to eat a later back press.
  expect(await phone.evaluate(() => history.state?.viewer)).toBeFalsy();
});

// ---- Asking the app for an image ------------------------------------------------------

/**
 * Gives the desk an image for `ref`: a small real PNG, padded with random bytes to `size` if
 * given (still decodable: what follows a PNG's end is ignored); `extra` adds `stopAfter` or
 * `skip`; with `choice`, it's what an `openImage` picking that path finds. Returns the bytes'
 * SHA-256, to compare with what's shown.
 */
const giveImage = (desk, ref, { size, choice, ...extra } = {}) => desk.evaluate(async ([ref, size, choice, extra]) => {
  const canvas = document.createElement("canvas");
  canvas.width = 40; canvas.height = 30;
  const g = canvas.getContext("2d");
  g.fillStyle = "#36a"; g.fillRect(0, 0, 40, 30);
  const blob = await new Promise(done => canvas.toBlob(done, "image/png"));
  let bytes = new Uint8Array(await blob.arrayBuffer());
  if (size) {
    const png = bytes;
    bytes = new Uint8Array(size);
    for (let at = 0; at < size; at += 65536) crypto.getRandomValues(bytes.subarray(at, at + 65536));
    bytes.set(png);
  }
  const image = { type: "image/png", bytes, ...extra };
  if (choice === undefined) window.desk.images[ref] = image;
  else ((window.desk.images[ref] ??= {}).chosen ??= {})[choice] = image;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
}, [ref, size, choice, extra]);

/** Gives the desk `error` for `ref`, keeping the images `chosen` for it; `extra` adds `choices`,
 *  sent as they are. */
const giveError = (desk, ref, error, extra = {}) => desk.evaluate(([ref, error, extra]) => {
  window.desk.images[ref] = { chosen: window.desk.images[ref]?.chosen, error, ...extra };
}, [ref, error, extra]);

/** The SHA-256 of the image the viewer shows, once it shows one. */
async function shownHash(phone) {
  await expect(phone.locator(".image-viewer .viewer-stage img")).toBeVisible();
  return phone.evaluate(async () => {
    const bytes = await (await fetch(document.querySelector(".image-viewer img").src)).arrayBuffer();
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
  });
}

const requests = async desk => (await deskReceived(desk)).filter(m => m.type === "openImage");
const sentPrompts = async desk => (await deskReceived(desk)).filter(m => m.type === "sendPrompt");
const viewerStatus = phone => phone.locator(".image-viewer .viewer-status");
const viewerButton = phone => phone.locator(".image-viewer .viewer-actions button");
const AFTER = phone => phone.locator(".image-ref", { hasText: "shots/after.png" });
const BEFORE_WIN = phone => phone.locator(".image-ref", { hasText: "the before shot" });
/** Tells the phone something it shows, so once it shows, everything sent before has landed. */
const syncPoint = async (desk, phone) => {
  await desk.evaluate(() => window.desk.send({ type: "usage", usage: { percent: 10, dailyUsd: 1, level: "ok" } }));
  await expect(phone.locator(".usage")).toHaveText("10% of $1.00 today");
};

/** Taps a reference while the viewer is open over the chat, which a finger can't reach past. */
const tapUnder = locator => locator.dispatchEvent("click");

test("a tap asks the app for the image by its turn and reference, and shows it", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  const hash = await giveImage(desk, "shots/after.png");
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("after.png");
  expect(await shownHash(phone)).toBe(hash);
  const [m] = await requests(desk);
  expect(m).toEqual({ v: 1, type: "openImage", id: expect.any(String), sessionId: "session-1", turn: 7, ref: "shots/after.png" });
});

test("a large image shows how much has arrived", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  const hash = await giveImage(desk, "shots/after.png", { size: 300_000, stopAfter: 3 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  // Three of its five 64 KB pieces.
  await expect(viewerStatus(phone)).toHaveText("Loading… 66%");
  const [m] = await requests(desk);
  await desk.evaluate(id => window.desk.release(id), m.id);
  expect(await shownHash(phone)).toBe(hash);
});

test("an image the app won't send shows that it couldn't be loaded", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await show(desk, "Check", TEXT);
  for (const error of ["refused", "not-image", "too-large"]) {
    await giveError(desk, "shots/after.png", error);
    await AFTER(phone).click();
    await expect(viewerStatus(phone), error).toHaveText("Couldn't load the image.");
    await expect(viewerButton(phone)).toHaveCount(0);
    await phone.locator(".viewer-close").click();
    await expect(phone.locator(".image-viewer")).toBeHidden();
  }
});

test("a name the app can't find offers to ask Claude for the full path, sending nothing until pressed", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveError(desk, "before.png", "not-found");
  await show(desk, "Check", "From `before.png`.");
  await phone.locator(".prompt-input").fill("a draft");
  await phone.locator(".image-ref").click();
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("before.png");
  await expect(viewerStatus(phone)).toHaveText("Couldn't find `before.png`.");
  await expect(viewerButton(phone)).toHaveText("Ask Claude for the full path");
  await expect(viewerButton(phone)).toBeEnabled();
  await syncPoint(desk, phone);
  expect(await sentPrompts(desk)).toEqual([]);
  await viewerButton(phone).click();
  await expect(phone.locator(".image-viewer")).toBeHidden();
  const ask = "What's the full path of `before.png`? Reply with just the full path, in backticks.";
  await expect.poll(() => sentPrompts(desk)).toEqual([{ v: 1, type: "sendPrompt", sessionId: "session-1", text: ask }]);
  // Shown faded until Claude has it, like a typed prompt; what's typed in the box stays.
  await expect(phone.locator(".chat .you.ghost")).toHaveText(ask);
  await expect(phone.locator(".prompt-input")).toHaveValue("a draft");
  // Already answered, so closing had nothing to cancel.
  expect(await desk.evaluate(() => window.desk.cancelled)).toEqual([]);
});

test("a name that matches more than one image says so, with the same button", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveError(desk, "shots\\rel.jpeg", "ambiguous");
  await show(desk, "Check", "See `shots\\rel.jpeg`.");
  await phone.locator(".image-ref").click();
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("rel.jpeg");
  await expect(viewerStatus(phone)).toHaveText("Found more than one `shots\\rel.jpeg`.");
  await expect(viewerButton(phone)).toHaveText("Ask Claude for the full path");
});

const TWINS = ["C:\\work\\proj\\shot.png", "C:\\work\\shots\\shot.png"];
const AMBIGUOUS = "Found more than one `shot.png`.";
const WHICH = "Claude gave only `shot.png`. Which one?";
const ASK = "Ask Claude for the full path";
const choiceButtons = phone => phone.locator(".image-viewer .viewer-actions button.viewer-choice");
const closeViewer = async phone => {
  await phone.locator(".viewer-close").click();
  await expect(phone.locator(".image-viewer")).toBeHidden();
};

/** A desk that finds `shot.png` in both of TWINS, each a different image, answering the name
 *  with `extra` (its `choices`); the chat names it. Returns the two images' hashes. */
async function twins(desk, extra = { choices: TWINS }) {
  const hashes = [];
  for (const choice of TWINS) hashes.push(await giveImage(desk, "shot.png", { choice, size: 2000 }));
  await giveError(desk, "shot.png", "ambiguous", extra);
  await show(desk, "Check", "Saved as `shot.png`.");
  return hashes;
}

test("with imageChoices, a name that matches several images lists them, and a tap opens that one", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imageChoices"]);
  const hashes = await twins(desk);
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText(WHICH);
  await expect(choiceButtons(phone)).toHaveText(TWINS);
  // Just the paths: nothing to ask Claude.
  await expect(viewerButton(phone)).toHaveCount(2);
  await choiceButtons(phone).nth(1).click();
  expect(await shownHash(phone)).toBe(hashes[1]);
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("shot.png");
  const [first, second] = await requests(desk);
  expect(first).toEqual({ v: 1, type: "openImage", id: expect.any(String), sessionId: "session-1", turn: 7, ref: "shot.png" });
  expect(second).toEqual({ ...first, id: expect.any(String), choice: TWINS[1] });
  expect(second.id).not.toBe(first.id);
  // The first was answered, so there was nothing to cancel.
  expect(await desk.evaluate(() => window.desk.cancelled)).toEqual([]);
});

test("a pick that fails says so as for any image, and Try again asks for the same pick", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imageChoices"]);
  await show(desk, "Check", "Saved as `shot.png`.");
  const hash = await giveImage(desk, "shot.png", { choice: TWINS[0], size: 200_000, skip: 1 });
  await giveError(desk, "shot.png", "ambiguous", { choices: TWINS });
  await phone.locator(".image-ref").click();
  await choiceButtons(phone).nth(0).click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  await desk.evaluate(c => { delete window.desk.images["shot.png"].chosen[c].skip; }, TWINS[0]);
  await viewerButton(phone).click();
  expect(await shownHash(phone)).toBe(hash);
  const [, picked, again] = await requests(desk);
  expect(picked.choice).toBe(TWINS[0]);
  expect(again).toEqual({ ...picked, id: expect.any(String) });
  // One the app refuses, as when that file has gone since.
  await closeViewer(phone);
  await phone.locator(".image-ref").click();
  await choiceButtons(phone).nth(1).click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveCount(0);
});

test("without imageChoices, or without choices, a name that matches several says so as before", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "plainPaths"]);
  await twins(desk);
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText(AMBIGUOUS);
  await expect(viewerButton(phone)).toHaveText(ASK);
  await closeViewer(phone);
  // imageChoices means nothing without images.
  await desk.evaluate(() => window.desk.send({ type: "features", features: ["imageChoices"] }));
  await expect(phone.locator(".image-ref")).toHaveCount(0);
  await desk.evaluate(() => window.desk.send({ type: "features", features: ["images", "imageChoices"] }));
  await giveError(desk, "shot.png", "ambiguous");
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText(AMBIGUOUS);
  await expect(viewerButton(phone)).toHaveText(ASK);
  await syncPoint(desk, phone);
  expect((await requests(desk)).map(m => m.choice)).toEqual([undefined, undefined]);
});

test("the list goes back to asking Claude once the app stops offering it", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imageChoices"]);
  await twins(desk);
  await phone.locator(".image-ref").click();
  await expect(choiceButtons(phone)).toHaveCount(2);
  await desk.evaluate(() => window.desk.send({ type: "features", features: ["images"] }));
  await expect(viewerStatus(phone)).toHaveText(AMBIGUOUS);
  await expect(viewerButton(phone)).toHaveText(ASK);
});

test("choices the page can't use are ignored, and the name says so as before", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imageChoices"]);
  await show(desk, "Check", "Saved as `shot.png`.");
  const many = Array.from({ length: 21 }, (_, i) => `C:\\work\\p${i}\\shot.png`);
  const bad = [
    null, TWINS[0], { 0: TWINS[0], 1: TWINS[1], length: 2 }, [], [TWINS[0]], [TWINS[0], ""], [TWINS[0], 7],
    [TWINS[0], null], [TWINS[0], [TWINS[1]]], many, [TWINS[0], `C:\\${"a".repeat(32_765)}`],
  ];
  for (const choices of bad) {
    await giveError(desk, "shot.png", "ambiguous", { choices });
    await phone.locator(".image-ref").click();
    await expect(viewerStatus(phone), JSON.stringify(choices).slice(0, 60)).toHaveText(AMBIGUOUS);
    await expect(viewerButton(phone)).toHaveText(ASK);
    await closeViewer(phone);
  }
});

test("the list takes 20 paths of up to 32,767 characters, as text, and scrolls at phone width", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imageChoices"]);
  await phone.setViewportSize({ width: 360, height: 640 });
  await show(desk, "Check", "Saved as `shot.png`.");
  const markup = "C:\\work\\<b>bold</b>\\shot.png";
  const longest = `C:\\${"a".repeat(32_764)}`;
  const paths = [markup, longest, ...Array.from({ length: 18 }, (_, i) => `C:\\work\\p${i}\\shot.png`)];
  await giveError(desk, "shot.png", "ambiguous", { choices: paths });
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText(WHICH);
  await expect(choiceButtons(phone)).toHaveCount(20);
  await expect(choiceButtons(phone).nth(0)).toHaveText(markup);
  await expect(phone.locator(".image-viewer .viewer-actions b")).toHaveCount(0);
  expect(await choiceButtons(phone).nth(1).textContent()).toBe(longest);
  const widths = await phone.evaluate(() => ({ page: document.documentElement.scrollWidth, view: window.innerWidth }));
  expect(widths.page).toBeLessThanOrEqual(widths.view);
  // A finger can scroll the list, which runs past the screen; the image's own gestures can't.
  expect(await phone.locator(".viewer-stage").evaluate(s => getComputedStyle(s).touchAction)).toBe("pan-y");
  const message = phone.locator(".viewer-message");
  expect(await message.evaluate(m => m.scrollHeight > m.clientHeight && getComputedStyle(m).overflowY)).toBe("auto");
  await choiceButtons(phone).nth(19).click();
  await expect.poll(async () => (await requests(desk)).at(-1).choice).toBe(paths[19]);
  // Not one the desk has, so it refuses.
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  expect(await phone.locator(".viewer-stage").evaluate(s => getComputedStyle(s).touchAction)).toBe("none");
});

test("the ask button can't be pressed, and says why, while the session can't take a prompt", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveError(desk, "before.png", "not-found");
  await show(desk, "Check", "From `before.png`.");
  await phone.locator(".image-ref").click();
  await expect(viewerButton(phone)).toBeEnabled();
  await desk.evaluate(s => window.desk.send({ type: "sessions", sessions: [{ ...s, canType: false }] }), SESSIONS[0]);
  await expect(viewerButton(phone)).toBeDisabled();
  await expect(phone.locator(".image-viewer .viewer-actions")).toContainText("Answer the prompt in the app first.");
  await desk.evaluate(s => window.desk.send({ type: "sessions", sessions: [s] }), SESSIONS[0]);
  await expect(viewerButton(phone)).toBeEnabled();
  await expect(phone.locator(".image-viewer .viewer-actions")).not.toContainText("Answer the prompt");
});

test("a full path that's gone says so, with no button", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveError(desk, WIN, "not-found");
  await show(desk, "Check", TEXT);
  await BEFORE_WIN(phone).click();
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("before.PNG");
  await expect(viewerStatus(phone)).toHaveText(`\`${WIN}\` isn't there any more.`);
  await expect(viewerButton(phone)).toHaveCount(0);
  // Rooted without a drive letter is a full path too.
  await phone.locator(".viewer-close").click();
  await giveError(desk, "/srv/shots/b.png", "not-found");
  await show(desk, "Check", "See `/srv/shots/b.png`.");
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText("`/srv/shots/b.png` isn't there any more.");
  await expect(viewerButton(phone)).toHaveCount(0);
});

test("a second tap cancels the first, whose late pieces are ignored", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveImage(desk, "shots/after.png", { size: 300_000, stopAfter: 1 });
  const hash = await giveImage(desk, WIN);
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  await tapUnder(BEFORE_WIN(phone));
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("before.PNG");
  expect(await shownHash(phone)).toBe(hash);
  const [first, second] = await requests(desk);
  expect(second.ref).toBe(WIN);
  expect(second.id).not.toBe(first.id);
  expect(await desk.evaluate(() => window.desk.cancelled)).toEqual([first.id]);
  // The cancel reached the desk before the new request did.
  const order = (await deskReceived(desk)).filter(m => m.id).map(m => `${m.type}:${m.id}`);
  expect(order).toEqual([`openImage:${first.id}`, `cancelImage:${first.id}`, `openImage:${second.id}`]);
  // The first one's pieces that were still on their way.
  await desk.evaluate(id => window.desk.release(id), first.id);
  await syncPoint(desk, phone);
  await expect(viewerStatus(phone)).toBeHidden();
  expect(await shownHash(phone)).toBe(hash);
});

test("closing the viewer while loading cancels the request", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveImage(desk, "shots/after.png", { size: 300_000, stopAfter: 1 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  await phone.locator(".viewer-close").click();
  await expect(phone.locator(".image-viewer")).toBeHidden();
  const [m] = await requests(desk);
  await expect.poll(() => desk.evaluate(() => window.desk.cancelled)).toEqual([m.id]);
  // Its late pieces open nothing.
  await desk.evaluate(id => window.desk.release(id), m.id);
  await syncPoint(desk, phone);
  await expect(phone.locator(".image-viewer")).toBeHidden();
});

test("a missing piece shows that it couldn't be loaded, and Try again asks afresh", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  const hash = await giveImage(desk, "shots/after.png", { size: 200_000, skip: 1 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  await desk.evaluate(() => { delete window.desk.images["shots/after.png"].skip; });
  await viewerButton(phone).click();
  expect(await shownHash(phone)).toBe(hash);
  const [first, second] = await requests(desk);
  expect(second).toEqual({ ...first, id: expect.any(String) });
  expect(second.id).not.toBe(first.id);
});

test("losing the connection mid-image closes the viewer, and pieces arriving late don't reopen it", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveImage(desk, "shots/after.png", { size: 300_000, stopAfter: 1 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  await desk.evaluate(() => window.desk.closeConnection());
  await expect(phone.locator(".image-viewer")).toBeHidden();
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("");
  await expect(phone.locator(".status")).toHaveText("Connected", { timeout: 30_000 });
  // The rest of the image comes over the new connection, for a request the page has dropped.
  const [{ id }] = await requests(desk);
  await desk.evaluate(id => window.desk.release(id), id);
  await syncPoint(desk, phone);
  await expect(phone.locator(".image-viewer")).toBeHidden();
  await expect(phone.locator(".image-viewer img")).toBeHidden();
  expect(await requests(desk)).toHaveLength(1);
});

test("the fixture's OneDrive-style path goes to the app and back unchanged", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  const { text, refs: [ref] } = fixture.cases.find(c => c.text.includes("OneDrive"));
  const hash = await giveImage(desk, ref);
  await show(desk, "Check", text);
  await phone.locator(".image-ref").click();
  await expect(phone.locator(".image-viewer .viewer-title")).toHaveText("é.png");
  expect(await shownHash(phone)).toBe(hash);
  expect((await requests(desk))[0].ref).toBe(ref);
});

test("pieces as typed arrays or ArrayBuffers make the same image", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  // A reference the desk doesn't know, so it stays quiet and the test answers instead.
  await show(desk, "Check", "See `quiet.png`.");
  await phone.locator(".image-ref").click();
  await expect.poll(async () => (await requests(desk)).length).toBe(1);
  const [{ id }] = await requests(desk);
  const shown = await phone.evaluate(async id => {
    const { takeImageMessage } = await import("/images.js");
    const canvas = document.createElement("canvas");
    canvas.width = 20; canvas.height = 20;
    const bytes = new Uint8Array(await (await new Promise(done => canvas.toBlob(done, "image/png"))).arrayBuffer());
    const half = Math.floor(bytes.length / 2);
    takeImageMessage({ type: "image", id, sessionId: "session-1", ref: "quiet.png", mime: "image/png", size: bytes.length, pieces: 2 });
    // A view into the middle of a bigger buffer, then a bare ArrayBuffer.
    const padded = new Uint8Array(half + 8);
    padded.set(bytes.subarray(0, half), 4);
    takeImageMessage({ type: "imagePiece", id, index: 0, data: padded.subarray(4, 4 + half) });
    takeImageMessage({ type: "imagePiece", id, index: 1, data: bytes.slice(half).buffer });
    takeImageMessage({ type: "imageDone", id });
    const blob = await (await fetch(document.querySelector(".image-viewer img").src)).blob();
    const got = new Uint8Array(await blob.arrayBuffer());
    return { type: blob.type, same: got.length === bytes.length && got.every((b, i) => b === bytes[i]) };
  }, id);
  expect(shown).toEqual({ type: "image/png", same: true });
});

test("images being turned off mid-image ends it as couldn't load", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await giveImage(desk, "shots/after.png", { size: 300_000, stopAfter: 1 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  await desk.evaluate(() => window.desk.send({ type: "features", features: [] }));
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveCount(0);
  const [m] = await requests(desk);
  await expect.poll(() => desk.evaluate(() => window.desk.cancelled)).toEqual([m.id]);
  // Its late pieces show nothing.
  await desk.evaluate(id => window.desk.release(id), m.id);
  await syncPoint(desk, phone);
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
});

test("a features message that keeps images leaves the one in flight alone", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  const hash = await giveImage(desk, "shots/after.png", { size: 300_000, stopAfter: 1 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  await desk.evaluate(() => window.desk.send({ type: "features", features: ["images"] }));
  const [m] = await requests(desk);
  await desk.evaluate(id => window.desk.release(id), m.id);
  expect(await shownHash(phone)).toBe(hash);
});

test("an error from the app while an image is on its way ends it as couldn't load", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await show(desk, "Check", "See `quiet.png`.");
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText("Loading…");
  await desk.evaluate(() => window.desk.send({ type: "error", message: "No such session" }));
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveCount(0);
});

test("an image that hears nothing for 20 seconds offers Try again", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"], { clock: true });
  const hash = await giveImage(desk, "shots/after.png", { size: 300_000, stopAfter: 1 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  const [m] = await requests(desk);
  // Each piece starts the wait again.
  await phone.clock.fastForward(15_000);
  await desk.evaluate(id => window.desk.send(window.desk.held[id].shift()), m.id);
  await expect(viewerStatus(phone)).toHaveText("Loading… 44%");
  await phone.clock.fastForward(15_000);
  await expect(viewerStatus(phone)).toHaveText("Loading… 44%");
  await phone.clock.fastForward(6_000);
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  await expect.poll(() => desk.evaluate(() => window.desk.cancelled)).toEqual([m.id]);
  await desk.evaluate(() => { delete window.desk.images["shots/after.png"].stopAfter; });
  await viewerButton(phone).click();
  expect(await shownHash(phone)).toBe(hash);
});

test("an image with no reply at all gives up after 20 seconds", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"], { clock: true });
  await show(desk, "Check", "See `quiet.png`.");
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText("Loading…");
  await phone.clock.fastForward(19_000);
  await expect(viewerStatus(phone)).toHaveText("Loading…");
  await phone.clock.fastForward(2_000);
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
});

test("pieces that fall short of the size the app gave offer Try again", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await show(desk, "Check", "See `quiet.png`.");
  await phone.locator(".image-ref").click();
  await expect.poll(async () => (await requests(desk)).length).toBe(1);
  const [{ id }] = await requests(desk);
  await phone.evaluate(async id => {
    const { takeImageMessage } = await import("/images.js");
    const canvas = document.createElement("canvas");
    canvas.width = 20; canvas.height = 20;
    const bytes = new Uint8Array(await (await new Promise(done => canvas.toBlob(done, "image/png"))).arrayBuffer());
    takeImageMessage({ type: "image", id, sessionId: "session-1", ref: "quiet.png", mime: "image/png", size: bytes.length + 10, pieces: 1 });
    takeImageMessage({ type: "imagePiece", id, index: 0, data: bytes });
    takeImageMessage({ type: "imageDone", id });
  }, id);
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  await expect(phone.locator(".image-viewer .viewer-stage img")).toBeHidden();
});

test("bytes that don't decode as an image offer Try again", async ({ context }) => {
  const { desk, phone } = await open(context, ["images"]);
  await desk.evaluate(() => {
    const bytes = new TextEncoder().encode("BM and then nothing a decoder can use");
    window.desk.images["broken.bmp"] = { type: "image/bmp", bytes };
  });
  await show(desk, "Check", "See `broken.bmp`.");
  await phone.locator(".image-ref").click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  await expect(phone.locator(".image-viewer .viewer-stage img")).toBeHidden();
  await viewerButton(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  expect(await requests(desk)).toHaveLength(2);
});

// A phone-sized image with a Full size option.

/**
 * What the desk finds for `ref`: a small WebP whose header carries `original` (its size says
 * what the button offers), and under `full` a larger PNG, `fullSize` bytes when given, with
 * `fullExtra` as for `giveImage`. Returns the SHA-256 of each.
 */
const giveReduced = (desk, ref, { originalSize = 3_400_000, fullSize, fullExtra = {} } = {}) => desk.evaluate(async ([ref, originalSize, fullSize, fullExtra]) => {
  const draw = async (w, h, color, type) => {
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext("2d");
    g.fillStyle = color; g.fillRect(0, 0, w, h);
    return new Uint8Array(await (await new Promise(done => canvas.toBlob(done, type))).arrayBuffer());
  };
  const reduced = await draw(40, 30, "#3a6", "image/webp");
  let full = await draw(80, 60, "#a36", "image/png");
  if (fullSize) {
    const png = full;
    full = new Uint8Array(fullSize);
    for (let at = 0; at < fullSize; at += 65536) crypto.getRandomValues(full.subarray(at, at + 65536));
    full.set(png);
  }
  const sha = async bytes => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
  window.desk.images[ref] = {
    type: "image/webp", bytes: reduced, original: { size: originalSize, width: 4000, height: 3000 },
    full: { type: "image/png", bytes: full, ...fullExtra },
  };
  return { reduced: await sha(reduced), full: await sha(full) };
}, [ref, originalSize, fullSize, fullExtra]);

test("formatMB picks the unit after rounding", async ({ page }) => {
  await page.goto("/index.html");
  const labels = await page.evaluate(async sizes => {
    const { formatMB } = await import("/format.js");
    return sizes.map(formatMB);
  }, [3_400_000, 500_000, 9_949_999, 9_960_000, 10_000_000, 124_000_000, 999_400_000, 999_600_000, 1_000_000_000, 1_240_000_000]);
  expect(labels).toEqual(["3.4 MB", "0.5 MB", "9.9 MB", "10 MB", "10 MB", "124 MB", "999 MB", "1.0 GB", "1.0 GB", "1.2 GB"]);
});

test("a reduced image offers Full size, and swaps the original in once it has all arrived", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"]);
  const hashes = await giveReduced(desk, "shots/after.png", { fullSize: 300_000, fullExtra: { stopAfter: 3 } });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  expect(await shownHash(phone)).toBe(hashes.reduced);
  await expect(viewerButton(phone)).toHaveText("Full size, 3.4 MB");
  await viewerButton(phone).click();
  await expect.poll(async () => (await requests(desk)).length).toBe(2);
  const [first, second] = await requests(desk);
  expect(first.full).toBeUndefined();
  expect(second).toEqual({ v: 1, type: "openImage", id: expect.any(String), sessionId: "session-1", turn: 7, ref: "shots/after.png", full: true });
  expect(second.id).not.toBe(first.id);
  // The reduced image stays, with the progress over it, and there's nothing to press meanwhile.
  await expect(viewerStatus(phone)).toHaveText("Loading… 66%");
  await expect(viewerButton(phone)).toHaveCount(0);
  expect(await shownHash(phone)).toBe(hashes.reduced);
  await desk.evaluate(id => window.desk.release(id), second.id);
  await expect(viewerStatus(phone)).toBeHidden();
  await expect.poll(() => shownHash(phone)).toBe(hashes.full);
  // The original has no larger one to offer.
  await expect(viewerButton(phone)).toHaveCount(0);
  expect(await desk.evaluate(() => window.desk.cancelled)).toEqual([]);
});

test("an image with no original shows no Full size button", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"]);
  const hash = await giveImage(desk, "shots/after.png");
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  expect(await shownHash(phone)).toBe(hash);
  await expect(viewerButton(phone)).toHaveCount(0);
  await expect(phone.locator(".image-viewer .viewer-actions")).toBeHidden();
});

test("a failed full fetch keeps the reduced image, says so, and Try again asks again", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"]);
  const hashes = await giveReduced(desk, "shots/after.png", { fullSize: 200_000, fullExtra: { skip: 1 } });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await viewerButton(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  expect(await shownHash(phone)).toBe(hashes.reduced);
  await desk.evaluate(() => { delete window.desk.images["shots/after.png"].full.skip; });
  await viewerButton(phone).click();
  await expect.poll(() => shownHash(phone)).toBe(hashes.full);
  const sent = await requests(desk);
  expect(sent.map(m => m.full)).toEqual([undefined, true, true]);
  expect(sent[2]).toEqual({ ...sent[1], id: expect.any(String) });
  expect(sent[2].id).not.toBe(sent[1].id);
});

test("an app error for the full image keeps the reduced one on screen", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"]);
  const hashes = await giveReduced(desk, "shots/after.png", { fullExtra: { error: "too-large" } });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await viewerButton(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  expect(await shownHash(phone)).toBe(hashes.reduced);
});

test("bytes that don't decode keep the reduced image and offer Try again", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"]);
  const hashes = await giveReduced(desk, "shots/after.png");
  await desk.evaluate(() => { window.desk.images["shots/after.png"].full.bytes = new Uint8Array(1000).fill(7); });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await viewerButton(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  expect(await shownHash(phone)).toBe(hashes.reduced);
});

test("a full fetch that hears nothing for 20 seconds keeps the reduced image and offers Try again", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"], { clock: true });
  const hashes = await giveReduced(desk, "shots/after.png", { fullSize: 300_000, fullExtra: { stopAfter: 1 } });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await viewerButton(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  const [, full] = await requests(desk);
  await phone.clock.fastForward(21_000);
  await expect(viewerStatus(phone)).toHaveText("Couldn't load the image.");
  await expect(viewerButton(phone)).toHaveText("Try again");
  expect(await shownHash(phone)).toBe(hashes.reduced);
  await expect.poll(() => desk.evaluate(() => window.desk.cancelled)).toEqual([full.id]);
});

test("closing the viewer while the full image loads cancels that request", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"]);
  await giveReduced(desk, "shots/after.png", { fullSize: 300_000, fullExtra: { stopAfter: 1 } });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await viewerButton(phone).click();
  await expect(viewerStatus(phone)).toHaveText("Loading… 22%");
  await phone.locator(".viewer-close").click();
  await expect(phone.locator(".image-viewer")).toBeHidden();
  await expect.poll(async () => (await requests(desk)).length).toBe(2);
  const [, full] = await requests(desk);
  await expect.poll(() => desk.evaluate(() => window.desk.cancelled)).toEqual([full.id]);
  await desk.evaluate(id => window.desk.release(id), full.id);
  await syncPoint(desk, phone);
  await expect(phone.locator(".image-viewer")).toBeHidden();
});

test("the Full size button stays inside a phone-width screen over the reduced image", async ({ context }) => {
  const { desk, phone } = await open(context, ["images", "imagePreview"]);
  await phone.setViewportSize({ width: 320, height: 568 });
  await giveReduced(desk, "shots/after.png", { originalSize: 1_240_000_000 });
  await show(desk, "Check", TEXT);
  await AFTER(phone).click();
  await expect(viewerButton(phone)).toHaveText("Full size, 1.2 GB");
  const box = await viewerButton(phone).boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(box.y + box.height).toBeLessThanOrEqual(568);
});
