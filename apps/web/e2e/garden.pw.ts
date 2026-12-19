import { expect, type Page, test } from "@playwright/test";

test("play, inspect a position, sell, withdraw and return", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?fake=live");
  await expect(page.getByText("Practice feed")).toBeVisible();
  await page.getByRole("button", { name: /^Play/ }).first().click();
  await expect(page.getByText(/1,000.00 DEW/).first()).toBeVisible();
  await page.getByRole("button", { name: "50", exact: true }).click();
  await page.getByRole("button", { name: /It will shake/ }).click();
  await page.getByRole("button", { name: /you · Storm/ }).click();
  await expect(page.getByText(/View owner/)).toBeVisible();
  await page.getByRole("button", { name: /Sell/ }).first().click();
  await expect(page.getByText(/Sold/)).toBeVisible();
  await page.getByText("Take your DEW home", { exact: true }).click();
  await page.getByLabel("Solana address").fill("11111111111111111111111111111111");
  await page.getByLabel("DEW amount").fill("20");
  await page.getByRole("button", { name: /Send DEW/ }).click();
  await expect(page.getByText(/20.00 DEW sent/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  expect(errors).toEqual([]);
});

const screens = {
  connecting: "Connecting",
  lost: "Frozen",
  warm: "Warming up",
  idle: "Between seasons",
  locked: "Trading closed",
  drawing: "Drawing the bell",
  void: "VOID",
  result: "Storm pays",
  recorded: "Recorded season, not live",
  unavailable: "Devnet unavailable",
};
for (const [state, copy] of Object.entries(screens))
  test(state, async ({ page }) => {
    await page.goto(`/?fake=${state}`);
    await expect(page.getByText(new RegExp(copy, "i")).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /It will shake/ })).toBeDisabled();
  });
const failures = {
  sponsor: "sponsor is out",
  limit: "Join limit",
  refused: "price changed",
};
for (const [state, copy] of Object.entries(failures))
  test(state, async ({ page }) => {
    await page.goto(`/?fake=${state}`);
    await page.getByRole("button", { name: /^Play/ }).first().click();
    if (state === "refused") await page.getByRole("button", { name: /It will shake/ }).click();
    await expect(page.getByRole("alert").filter({ hasText: new RegExp(copy, "i") })).toBeVisible();
  });

test("the plain Vite entry renders without console or script errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  // Exercise the real entry and Solana imports without a running API or devnet.
  await page.route("/api/config", (route) => route.fulfill({ json: {} }));
  await page.route("/season.json", (route) => route.fulfill({ json: {} }));
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText("Devnet unavailable")).toBeVisible();
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", /^data:image\/svg\+xml/);
  expect(errors).toEqual([]);
});

async function measure(page: Page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    const rect = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) throw Error(`Missing ${selector}`);
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x: x + scrollX, y: y + scrollY, width, height };
    };
    return {
      bar: rect(".trade").y,
      storm: rect(".order.storm"),
      calm: rect(".order.calm"),
    };
  });
}

test("all scenarios keep the trade bar and both buttons in place", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const scenarios = {
    live: "Practice feed",
    storm: "Practice feed",
    still: "Practice feed",
    ...screens,
    sponsor: "Practice feed",
    limit: "Practice feed",
    refused: "Practice feed",
  };
  const measurements: Record<string, Awaited<ReturnType<typeof measure>>> = {};
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  async function check(state: string, joined = false) {
    const key = joined ? `joined/${state}` : state;
    const baseline = joined ? "joined/live" : "live";
    const bounds = await measure(page);
    measurements[key] = bounds;
    expect.soft(bounds, key).toEqual(measurements[baseline]);
    for (const order of [bounds.storm, bounds.calm]) {
      expect.soft(order.y + order.height, key).toBeLessThanOrEqual(height);
    }
    expect
      .soft(await page.evaluate(() => document.documentElement.scrollWidth), key)
      .toBeLessThanOrEqual(width);
  }
  for (const [state, text] of Object.entries(scenarios)) {
    await test.step(state, async () => {
      await page.goto(`/?fake=${state}`);
      await expect(page.getByText(new RegExp(text, "i")).first()).toBeVisible();
      await check(state);
      if (["connecting", "lost", "recorded", "unavailable"].includes(state)) return;
      await page.locator("header .play").click();
      if (state === "limit" || state === "sponsor") {
        await expect(page.getByRole("alert")).toContainText(failures[state]);
        await check(`${state}/error`);
        return;
      }
      await expect(page.locator(".balance")).toBeVisible();
      await check(state, true);
      if (state === "result" || state === "void" || state === "idle") {
        await page.locator(".order.calm").click();
        await expect(page.locator(".phase")).toContainText("Trading open");
        await expect(page.getByRole("button", { name: /Sell/ })).toBeVisible();
        await check(`${state}/next-season`, true);
      }
      if (state === "refused") {
        await page.locator(".order.storm").click();
        await expect(page.getByRole("alert")).toContainText(failures.refused);
        await check("refused/error", true);
      }
    });
  }
  await testInfo.attach("trade-bar-pixels.json", {
    body: JSON.stringify(measurements, null, 2),
    contentType: "application/json",
  });
});

test("the ruler ends at its box and hints leave the trace clear", async ({ page }) => {
  await page.goto("/?fake=live");
  await page.locator("header .play").click();
  const hint = page.getByText(/Tall spikes/);
  await expect(hint).toBeVisible();
  const bottom = await page.locator(".roll").evaluate((el) => el.getBoundingClientRect().bottom);
  expect(await hint.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
    bottom,
  );
  const axis = await page.locator(".ruler > svg").evaluate((svg) => {
    const ruler = svg.getBoundingClientRect();
    const axis = svg.querySelector(":scope > line, :scope > path");
    if (!axis) throw Error("Missing axis");
    const line = axis.getBoundingClientRect();
    return { left: line.left - ruler.left, right: line.right - ruler.right };
  });
  expect(Math.abs(axis.left)).toBeLessThan(0.5);
  expect(Math.abs(axis.right)).toBeLessThan(0.5);
});

test("buying either side keeps Sell directly below the visible orders", async ({ page }) => {
  await page.goto("/?fake=live");
  await page.locator("header .play").click();
  await expect(page.locator(".balance")).toBeVisible();
  const before = await measure(page);
  for (const side of ["storm", "calm"]) {
    await page.locator(`.order.${side}`).click();
    await expect(page.getByRole("button", { name: /Sell/ })).toHaveCount(side === "storm" ? 1 : 2);
    expect(await measure(page)).toEqual(before);
    for (const selector of [".strip", ".scale", ".garden", ".orders", ".holding"]) {
      await expect(page.locator(selector)).toBeInViewport({ ratio: 1 });
    }
    for (const sell of await page.getByRole("button", { name: /Sell/ }).all()) {
      await expect(sell).toBeInViewport({ ratio: 1 });
    }
    const position = await page
      .locator(".holding")
      .evaluate((el) => el.getBoundingClientRect().top);
    const gap = position - before.storm.y - before.storm.height;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(16);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  }
});

test("the proof uses local evidence, fits the screen and links to settlement", async ({ page }) => {
  const unexpected: string[] = [];
  page.on("pageerror", (e) => unexpected.push(e.message));
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.hostname !== "127.0.0.1" || url.pathname.startsWith("/api/")) {
      unexpected.push(req.url());
    }
  });
  await page.goto("/proof");
  await expect(page.getByRole("heading", { name: /Season evidence/ })).toBeVisible();
  const ledger = page.getByRole("table");
  if (await ledger.isVisible()) {
    const settlements = ledger.getByRole("link", { name: /Settlement for season/ });
    await expect(settlements.first()).toHaveAttribute(
      "href",
      /^https:\/\/explorer.solana.com\/tx\//,
    );
    const count = await settlements.count();
    expect(count).toBeGreaterThan(0);
    await page.getByRole("combobox").selectOption({ index: count - 1 });
    const label = await settlements.last().getAttribute("aria-label");
    const id = label?.split(" ").at(-1);
    await expect(page.locator("code")).toContainText(`python3 -I scripts/verify.py --season ${id}`);
  } else {
    await expect(page.getByText(/No verified seasons yet/)).toBeVisible();
  }
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  expect(unexpected).toEqual([]);
});
