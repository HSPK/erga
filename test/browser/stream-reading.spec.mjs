import { test, expect } from "@playwright/test";
import { CONTROL_URL, expandSessionProjects, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";

async function control(page, action, data) {
  const response = await page.request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
}

async function connect(page, id) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
  await page.locator("#events .event.assistant").first().waitFor();
  await page.evaluate(() => document.fonts.ready);
}

async function readAboveTail(page, touch) {
  const events = page.locator("#events");
  const box = await events.boundingBox();
  const x = box.x + box.width * .45, y = box.y + box.height / 2;
  if (touch) {
    const cdp = await page.context().newCDPSession(page);
    const send = (type, dy) => cdp.send("Input.dispatchTouchEvent", {
      type, touchPoints: dy === undefined ? [] : [{ x, y: y + dy }],
    });
    await send("touchStart", -160);
    for (const offset of [-90, -20, 50, 120, 160]) await send("touchMove", offset);
    await page.waitForTimeout(130);
    await send("touchEnd");
    await cdp.detach();
  } else {
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -320);
  }
  await expect.poll(() => events.evaluate(el => el.scrollTop)).toBeLessThan(-160);
  await page.waitForTimeout(200);
}

async function trackLine(page, prefix) {
  await page.locator("#events").evaluate((el, prefix) => {
    const bounds = el.getBoundingClientRect(), middle = (bounds.top + bounds.bottom) / 2;
    const lines = () => [...el.querySelectorAll(".markdown p")].filter(row => row.textContent.startsWith(prefix));
    const nearest = lines().sort((a, b) =>
      Math.abs(a.getBoundingClientRect().top - middle) - Math.abs(b.getBoundingClientRect().top - middle))[0];
    const top = nearest.getBoundingClientRect().top, text = nearest.textContent;
    if (top < bounds.top || top > bounds.bottom) throw new Error("The reading line is not visible");
    const trace = window.readingTrace = { text, lost: 0, shift: 0, times: [] };
    function sample(time) {
      const line = lines().find(row => row.textContent === text);
      if (!line) trace.lost++;
      else trace.shift = Math.max(trace.shift, Math.abs(line.getBoundingClientRect().top - top));
      trace.times.push(time);
      window.readingFrame = requestAnimationFrame(sample);
    }
    window.readingFrame = requestAnimationFrame(sample);
  }, prefix);
}

async function expectStable(page, info) {
  const trace = await page.evaluate(async () => {
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
    cancelAnimationFrame(window.readingFrame);
    const { text, lost, shift, times } = window.readingTrace;
    const dt = times.slice(1).map((time, i) => time - times[i]).sort((a, b) => a - b);
    return { text, lost, shift, frames: dt.length, p95: dt[Math.ceil(dt.length * .95) - 1], worst: dt.at(-1) };
  });
  console.log(info.titlePath.slice(-2).join(" "), JSON.stringify(trace));
  await page.screenshot({ path: info.outputPath("reading.png"), fullPage: true });
  expect(trace.frames).toBeGreaterThan(2);
  expect(trace.lost).toBe(0);
  expect(trace.shift).toBeLessThan(2);
}

const paragraphs = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}-${i} Text.\n\n`).join("");

async function native(page, adapter) {
  await control(page, "reset", { history: 1 });
  const id = `${MACHINE}:${adapter}:payments`, generation = `gen-${adapter}`;
  await control(page, "session", { id: PAYMENTS, patch: { id, generation, adapter, title: `${adapter} fixture` } });
  await control(page, "events", { id, type: "user.message", prefix: "Generate a long answer" });
  return { id, generation };
}

async function claude(page, initial = paragraphs("Live", 48)) {
  const { id, generation } = await native(page, "claude");
  const preview = { generation, revision: 1, timestamp: new Date().toISOString(),
    id: "11111111-1111-4111-8111-111111111112", text: initial };
  let active = true;
  await page.route(/\/bootstrap\?|\/sync\?/, async route => {
    const response = await route.fetch();
    if (!active || !decodeURIComponent(route.request().url()).includes(id)) return route.fulfill({ response });
    const window = { ...preview, text: preview.text.slice(-8192), offset: Math.max(0, preview.text.length - 8192) };
    await route.fulfill({ response, json: { ...await response.json(), preview: window } });
  });
  await connect(page, id);
  await expect(page.locator("#events")).toContainText(initial.trim().split("\n").at(-1));
  return {
    async extend(chunk = `Live-${47 + preview.revision} Text.\n\n`) {
      preview.revision++;
      preview.text += chunk;
      await control(page, "native-history", { id });
    },
    async commit() {
      active = false;
      await control(page, "events", { id, data: { content: preview.text, phase: "final_answer" } });
    },
  };
}

for (const width of [1440, 390]) test.describe(`stream reading ${width}`, () => {
  const touch = width === 390;
  test.use({ viewport: { width, height: 900 }, hasTouch: touch, isMobile: touch });

  test("a preview reading position cannot invalidate a saved draft", async ({ page }) => {
    await claude(page);
    const message = page.locator("#message"), draft = "Keep this unsent draft";
    await message.fill(draft);
    await message.blur();
    await readAboveTail(page, touch);
    await expect(page.locator("#toast")).not.toContainText("invalid reading.sequence");
    await page.reload();
    await expect(message).toHaveValue(draft);
  });

  test("Claude preview growth and commit keep the same paragraph", async ({ page }, info) => {
    const stream = await claude(page);
    await readAboveTail(page, touch);
    await trackLine(page, "Live-");
    for (let i = 0; i < 20; i++) {
      await stream.extend();
      await page.waitForTimeout(55);
    }
    await expect(page.locator('#events [data-entry-key^="preview:"]')).toContainText("Live-67");
    await stream.commit();
    await expect(page.locator('#events [data-entry-key^="event:"]').last()).toContainText("Live-67");
    await expectStable(page, info);
  });

  for (const initial of [500, 700]) test(`rolling preview and delayed full body keep the reading line from ${initial} paragraphs`, async ({ page }, info) => {
    const stream = await claude(page, paragraphs("Live", initial));
    await readAboveTail(page, touch);
    await trackLine(page, "Live-");
    for (let i = 0; i < 8; i++) {
      await stream.extend(paragraphs(`More${i}`, 26));
      await page.waitForTimeout(60);
    }
    await page.route("**/events/*", async route => {
      await page.waitForTimeout(250);
      await route.continue();
    });
    await stream.commit();
    await expect(page.locator('#events [data-entry-key^="event:"]').last()).toContainText("More7-25");
    await expectStable(page, info);
  });

  test("returning to a rolling Claude preview reveals the newest text", async ({ page }) => {
    const stream = await claude(page, paragraphs("Live", 500));
    await readAboveTail(page, touch);
    const update = page.waitForResponse(response => response.url().includes("/sync?"));
    await stream.extend(paragraphs("More", 200));
    await update;
    const events = page.locator("#events");
    await events.press("End");
    await expect(events).toContainText("More-199");
    await expect.poll(() => events.evaluate(el => Math.abs(el.scrollTop))).toBeLessThan(2);
  });

  for (const count of [38, 220]) test(`Codex revisions replace one slot without pulling back to the tail from ${count} paragraphs`, async ({ page }, info) => {
    const { id } = await native(page, "codex");
    const append = length => control(page, "events", { id, data: { content: paragraphs("Part", length) } });
    await append(count);
    await connect(page, id);
    const row = page.locator("#events .event.assistant");
    await expect(row).toContainText(`Part-${count - 1} Text.`);
    const sequence = Number(await row.getAttribute("data-sequence"));
    // The fixture normally appends rows. Codex revises one slot, including detail reads.
    const recorded = new Map();
    await page.route("**/events/*", async route => {
      const url = new URL(route.request().url());
      const original = recorded.get(decodeURIComponent(url.pathname.split("/").at(-1)));
      if (original) url.searchParams.set("sequence", String(original));
      const response = await route.fetch({ url: url.href });
      expect(response.ok()).toBe(true);
      await route.fulfill({ response, json: { ...await response.json(), sequence } });
    });
    await page.route(/\/sync\?/, async route => {
      const response = await route.fetch(), data = await response.json();
      for (const entry of data.events.events) if (entry.event.data.content?.startsWith("Part-")) {
        recorded.set(entry.event.id, entry.sequence);
        entry.sequence = sequence;
        data.events.oldestCursor = sequence;
      }
      await route.fulfill({ response, json: data });
    });
    await readAboveTail(page, touch);
    await trackLine(page, "Part-");
    const events = page.locator("#events");
    if (touch) await events.evaluate(el => {
      const point = new Touch({ identifier: 1, target: el, clientX: 180, clientY: 400 });
      el.dispatchEvent(new TouchEvent("touchstart", { touches: [point] }));
    });
    for (let i = count + 1; i <= count + 20; i++) {
      await append(i);
      if (touch && i === count + 1) {
        await expect(events).toHaveAttribute("data-synced-through", String(sequence + 1));
        await expect(row.locator(".running-row")).toHaveCount(1);
        await events.evaluate(el => el.dispatchEvent(new TouchEvent("touchend", { touches: [] })));
      }
      await expect(row).toContainText(`Part-${i - 1} Text.`);
    }
    await expect(row).toHaveCount(1);
    await expectStable(page, info);
  });

  test("a final answer keeps visible progress open until manually folded", async ({ page }, info) => {
    await control(page, "reset", { history: 1 });
    await control(page, "events", { type: "user.message", prefix: "Work" });
    await control(page, "events", { count: 36, prefix: "Progress", data: { phase: "commentary" } });
    await connect(page, PAYMENTS);
    await readAboveTail(page, touch);
    await trackLine(page, "Progress");
    await control(page, "events", { data: { content: "The final answer.", phase: "final_answer" } });
    const fold = page.locator("#events .tool-toggle");
    await expect(page.locator("#events")).toHaveAttribute("data-synced-through", "39");
    await expectStable(page, info);
    await page.locator("#events").press("Home");
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "false");
  });
});
