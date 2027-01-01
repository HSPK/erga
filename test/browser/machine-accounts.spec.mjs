import { expect, test } from "@playwright/test";
import { CONTROL_URL, expandSessionProjects, MACHINE, OTHER_MACHINE_HOSTNAME, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";

function settingsLayout(page) {
  return page.locator("#settings-page").evaluate(panel =>
    [...panel.querySelectorAll(".agent-account-heading, .agent-account, #agent-access, #settings-launch-model, #agent-model")]
      .map(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x, y, width, height };
      }));
}

test("expired sign-in retries with a new ID and refreshes accounts without losing edits", async ({ page, request }) => {
  await control(request, "reset");
  const ids = [];
  const refresh = Promise.withResolvers();
  let signedIn = false;
  await page.route("**/machines/*/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "agent-settings" && query.agent === "codex" && signedIn) {
      await refresh.promise;
      const response = await route.fetch();
      return route.fulfill({ json: { ...await response.json(), signedIn, accounts: [{ login: "new-user", active: true }] } });
    }
    if (query.operation !== "agent-login") return route.continue();
    const { operation, agent, id, action } = query;
    if (action === "start") ids.push(id);
    const state = action === "start" ? { phase: "starting" }
      : ids.length === 1 ? { phase: "failed", reason: "expired" } : { phase: "complete" };
    signedIn = state.phase === "complete";
    return route.fulfill({ json: { operation, agent, id, state } });
  });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#workspace-menu-toggle").click();
  await page.locator(".settings-navigation").getByRole("button", { name: "Codex" }).click();
  const accounts = page.getByRole("region", { name: "Accounts" });
  await page.locator("#agent-model").fill("draft");
  const layout = await settingsLayout(page);
  await accounts.getByRole("button", { name: "Sign in" }).click();
  const popup = page.getByRole("dialog", { name: "OpenAI sign-in" });
  await expect(popup.getByRole("status", { name: "Starting sign-in" })).toBeVisible();
  expect(await settingsLayout(page)).toEqual(layout);
  await expect(popup.getByRole("alert")).toContainText("expired");
  expect(await settingsLayout(page)).toEqual(layout);
  await popup.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("status", { name: "Refreshing accounts" })).toBeVisible();
  expect(await settingsLayout(page)).toEqual(layout);
  await expect(page.locator("#agent-model")).toHaveValue("draft");
  refresh.resolve();
  await expect(accounts).toContainText("new-user");
  await expect(popup).toBeHidden();
  await expect(page.locator("#agent-model")).toHaveValue("draft");
  expect(new Set(ids).size).toBe(2);
});

async function control(request, action) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
  return response.json();
}

for (const width of [1440, 360]) test.describe(`Machine accounts at ${width}px`, () => {
  test.use({ viewport: { width, height: 820 }, hasTouch: width === 360 });
  test("shows all CLI users, switches through native login, and never targets a conversation", async ({ page, request }, info) => {
    await control(request, "reset");
    const activate = locator => width === 360 ? locator.tap() : locator.click();
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await activate(page.locator("#connect"));
    await expandSessionProjects(page);
    await activate(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`));
    await activate(page.locator("#session-actions-toggle"));
    await expect(page.getByRole("menuitem", { name: "Info", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Switch user" })).toBeDisabled();
    await page.keyboard.press("Escape");
    if (width === 360) await activate(page.locator("#conversation-nav-toggle"));
    await activate(page.locator("#workspace-menu-toggle"));
    await activate(page.getByRole("button", { name: "GitHub Copilot", exact: true }));
    const accounts = page.getByRole("region", { name: "Accounts" });
    await expect(accounts.getByRole("listitem")).toHaveCount(2);
    await expect(accounts.getByRole("listitem").first()).toContainText("fixture-user");
    await expect(accounts.getByRole("listitem").first()).toContainText("Current");
    await expect(accounts.getByRole("listitem").last()).toContainText("github.example.org");
    await expect(accounts.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    await expect(page.locator("#agent-session")).toHaveCount(0);
    await expect(page.locator(".agent-actions")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("accounts.png"), fullPage: true, animations: "disabled" });
    const calls = [];
    page.on("request", req => {
      if (req.url().endsWith(`/machines/${MACHINE}/workspace`)) calls.push(req.postDataJSON());
    });
    await expect(page.locator("#settings-launch-model")).toBeEnabled();
    const before = await settingsLayout(page);
    await activate(accounts.getByRole("button", { name: "Switch account" }));
    const github = page.getByRole("dialog", { name: "GitHub sign-in" });
    await expect(github.getByRole("link", { name: "Open GitHub" })).toHaveAttribute("href", "https://github.com/login/device");
    await expect(github).toBeInViewport({ ratio: 1 });
    expect(await settingsLayout(page)).toEqual(before);
    const start = calls.find(query => query.action === "start");
    expect(start).toMatchObject({ operation: "agent-login", agent: "copilot" });
    await page.screenshot({ path: info.outputPath("copilot-sign-in.png"), fullPage: true, animations: "disabled" });
    await expect(accounts.getByRole("listitem")).toHaveCount(2);
    await activate(page.locator("#settings-launch-machine"));
    await activate(page.getByRole("option", { name: OTHER_MACHINE_HOSTNAME }));
    await expect(accounts).toContainText("Not signed in");
    await expect.poll(() => calls.find(query => query.action === "cancel")).toEqual({ ...start, action: "cancel" });
    await expect(github).toBeHidden();
    await expect(accounts.getByRole("listitem")).toHaveCount(0);
    await expect(accounts.getByRole("button", { name: "Sign in" })).toBeVisible();
    await activate(page.getByRole("button", { name: "Claude Code", exact: true }));
    await expect(accounts).toContainText("claude@example.org");
    const beforeClaude = await settingsLayout(page);
    await activate(accounts.getByRole("button", { name: "Switch account" }));
    const claude = page.getByRole("dialog", { name: "Claude sign-in" });
    const code = claude.getByLabel("Authorization code");
    await expect(code).toBeVisible();
    await expect(code).not.toBeFocused();
    await expect(claude).toBeInViewport({ ratio: 1 });
    expect(await settingsLayout(page)).toEqual(beforeClaude);
    await page.screenshot({ path: info.outputPath("claude-sign-in.png"), fullPage: true, animations: "disabled" });
    if (width === 360) {
      await activate(code);
      await page.setViewportSize({ width: 320, height: 450 });
      await expect(code).toBeInViewport({ ratio: 1 });
      await expect(claude.getByRole("button", { name: "Continue" })).toBeInViewport({ ratio: 1 });
      await page.setViewportSize({ width, height: 820 });
    }
    await code.fill("fixture-code#fixture-state");
    const refresh = page.waitForRequest(req => req.url().endsWith("/workspace") &&
      req.postDataJSON()?.operation === "agent-settings" && req.postDataJSON()?.agent === "claude");
    await activate(claude.getByRole("button", { name: "Continue" }));
    await refresh;
    await expect(claude).toBeHidden();
    await expect(accounts.getByRole("button", { name: "Switch account" })).toBeVisible();
    expect(calls.some(query => query.operation === "terminal-open")).toBe(false);
    expect((await control(request, "commands")).commands).toEqual([]);
  });
});
