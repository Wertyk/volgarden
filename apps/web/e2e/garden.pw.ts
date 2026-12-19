import { expect, type Page, test } from "@playwright/test";

async function play(page: Page) {
  const button = page.locator("header .play");
  await expect(button).toBeEnabled();
  await button.click();
}

test("play, inspect a position, sell, withdraw and return", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?fake=live");
  await expect(page.getByText("Practice feed")).toBeVisible();
  await play(page);
  await expect(page.locator(".balance")).toHaveText("1,000.00 DEW");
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
  await expect(page.getByText(/20\.00\sDEW sent/)).toBeVisible();
  await expect(page.locator(".balance")).toBeVisible();
  await expect(page.locator(".order.storm")).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  expect(errors).toEqual([]);
});

test("M3-16 archives the old device and shares one replacement across tabs", async ({ page }) => {
  await page.goto("/?fake=live");
  const result = await page.evaluate(async () => {
    const url = "/src/device.ts";
    const { keyFor }: typeof import("../src/device") = await import(url);
    const market = "test-market";
    const replace = "test-player";
    const original = await keyFor(market, true);
    const [a, b] = await Promise.all([keyFor(market, { replace }), keyFor(market, { replace })]);
    const active = await keyFor(market, false);
    const archived = await new Promise<CryptoKeyPair>((resolve, reject) => {
      const request = indexedDB.open("volgarden", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction("devices");
        const old = tx.objectStore("devices").get([market, replace]);
        tx.oncomplete = () => {
          request.result.close();
          resolve(old.result);
        };
        tx.onabort = () => reject(tx.error);
      };
    });
    if (!original || !archived || !active || !a || !b) throw Error("Missing browser device");
    const data = new Uint8Array([1]);
    const signed = await crypto.subtle.sign("Ed25519", a.privateKey, data);
    const matches = (pair: CryptoKeyPair) =>
      crypto.subtle.verify("Ed25519", pair.publicKey, signed, data);
    const previous = await crypto.subtle.sign("Ed25519", original.privateKey, data);
    return {
      replaced: !(await matches(original)),
      retained: await crypto.subtle.verify("Ed25519", archived.publicKey, previous, data),
      shared: (await matches(b)) && (await matches(active)),
    };
  });
  expect(result).toEqual({ replaced: true, retained: true, shared: true });
});

test("reload at every withdrawal step returns the player with one payment", async ({ page }) => {
  const destination = "Dc7M11111111111111111111111111111111111112RJ";
  await page.goto("/?fake=cash");
  await play(page);
  await expect(page.locator(".balance")).toHaveText("1,000.00 DEW");
  await page.getByText("Take your DEW home", { exact: true }).click();
  await page.getByLabel("Solana address").fill(destination);
  await page.getByLabel("DEW amount").fill("123.45");
  await page.getByRole("button", { name: "Send DEW" }).click();
  const receipt = page.locator(".payment");
  const checkPayment = async () => {
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText("123.45 DEW sent to Dc7M…2RJ");
    const address = receipt.getByTitle(destination);
    await expect(address).toHaveAccessibleName(destination);
    await expect(address).toHaveCSS("font-family", /Plex/);
    await expect(receipt.getByRole("link", { name: /Transaction/ })).toHaveAttribute(
      "href",
      "https://explorer.solana.com/tx/practicePayment?cluster=devnet",
    );
  };
  for (let step = 1; step <= 5; step++) {
    await expect(page.getByText(new RegExp(`Step ${step} of 5`))).toBeVisible();
    await expect(page.locator("#cash button, header .play")).toHaveCount(0);
    await expect(page.locator(".order.storm")).toBeDisabled();
    if (step === 5) await checkPayment();
    else await expect(receipt).toHaveCount(0);
    await page.reload();
  }
  await expect(page.locator(".balance")).toHaveText("876.55 DEW");
  await expect(page.locator(".order.calm")).toBeEnabled();
  await checkPayment();
  await page.reload();
  await expect(page.locator(".balance")).toHaveText("876.55 DEW");
  await checkPayment();
});

const screens = {
  connecting: "Connecting",
  lost: "Frozen",
  warm: "Warming up",
  idle: "Between seasons",
  locked: "Trading closed",
  drawing: "Drawing the bell",
  void: "VOID",
  result: "Storm pays [0-9]",
  recorded: "Recorded season, not live",
  unavailable: "Devnet unavailable",
};
test("the bell draws before it strikes, then a win can be copied", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/?fake=bell");
  await expect(page.locator(".phase")).toContainText("Trading closed");
  await expect(page.locator(".phase")).toContainText("Drawing the bell");
  await expect(page.locator(".lockLabel")).toContainText("Drawing");
  const drawing = await measure(page);
  await expect(page.getByText(/Storm pays [0-9]/)).toHaveCount(0);
  await expect
    .poll(() => page.locator(".bulletin").textContent(), { intervals: [75] })
    .toContain("Bell struck at 106s");
  await expect(page.locator(".lockLabel")).toHaveText("Bell · 106s");
  await expect(page.locator(".result")).toContainText("Storm pays");
  expect(await measure(page)).toEqual(drawing);
  const profit = await page.locator(".holding span").innerText();
  expect(profit).toMatch(/^P&L \+[\d,.]+$/);
  await page.getByRole("button", { name: "Copy result" }).click();
  await expect(page.getByText("Copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `I read the storm right: ${profit.slice(4)} DEW on VolGarden, season 4. Guess how hard it shakes → ${new URL(page.url()).origin}`,
  );
});
for (const [state, copy] of Object.entries(screens))
  test(state, async ({ page }) => {
    await page.goto(`/?fake=${state}`);
    await expect(page.getByText(new RegExp(copy, "i")).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /It will shake/ })).toBeDisabled();
  });
const failures = {
  sponsor: "sponsor is out",
  limit: "Join limit",
  refused: "The price moved. Check the new price.",
};
for (const [state, copy] of Object.entries(failures))
  test(state, async ({ page }) => {
    await page.goto(`/?fake=${state}`);
    await play(page);
    if (state === "refused") {
      const price = page.locator(".order.storm strong");
      const before = await price.innerText();
      await page.locator(".order.storm").click();
      await expect(price).not.toHaveText(before);
      await expect(page.locator(".order.storm")).toContainText("Pays up to");
      await expect(page.locator(".tradeNote").getByRole("alert")).toBeInViewport({ ratio: 1 });
    }
    await expect(page.locator(".tradeNote").getByRole("alert")).toContainText(copy);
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
      return { x, y, width, height };
    };
    return {
      scrollY: window.scrollY,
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
    cash: "Practice feed",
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
    expect.soft(bounds.scrollY, key).toBe(0);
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
      await play(page);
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
  await play(page);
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
  const label = page.getByText("0.50 line", { exact: true });
  await expect(label).toBeInViewport({ ratio: 1 });
  expect(
    await label.evaluate((element) => {
      const text = element.getBoundingClientRect();
      const rule = element.closest(".ruler");
      const box = rule?.getBoundingClientRect();
      const mark = rule?.querySelector(".strikeLine")?.getBoundingClientRect();
      return (
        box &&
        mark &&
        text.left >= box.left &&
        text.right <= box.right &&
        text.bottom <= mark.top &&
        text.left <= mark.left &&
        mark.left <= text.right
      );
    }),
  ).toBe(true);
});

test("buying either side keeps Sell directly below the visible orders", async ({ page }) => {
  await page.goto("/?fake=live");
  await play(page);
  await expect(page.locator(".balance")).toBeVisible();
  const before = await measure(page);
  expect(before.scrollY).toBe(0);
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
    const { gaps, scrollY } = await page.locator(".holding").evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      return {
        scrollY: window.scrollY,
        gaps: [...document.querySelectorAll(".order")].map(
          (order) => top - order.getBoundingClientRect().bottom,
        ),
      };
    });
    expect(scrollY).toBe(0);
    const gap = page.viewportSize()?.width === 390 ? 8 : 6;
    expect(gaps).toEqual([gap, gap]);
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
