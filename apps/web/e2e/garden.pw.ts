import { expect, type Page, type TestInfo, test } from "@playwright/test";

async function play(page: Page) {
  const button = page.locator(".play");
  await expect(button).toBeEnabled();
  await button.click();
}

async function checkOwnerCard(page: Page) {
  const card = page.locator(".specimen");
  await expect(card).toBeInViewport({ ratio: 1 });
  const bounds = await card.evaluate((el) => {
    const plant = document.querySelector('.plant[aria-expanded="true"]');
    if (!plant) throw Error("Missing selected plant");
    const anchor = plant.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const center = anchor.left + anchor.width / 2;
    const covered = [...document.querySelectorAll(".reading,.result,.ruler")].filter((node) => {
      const r = node.getBoundingClientRect();
      return box.left < r.right && box.right > r.left && box.top < r.bottom && box.bottom > r.top;
    });
    return {
      width: box.width,
      above: box.bottom <= anchor.top && box.left <= center && center <= box.right,
      covered: covered.map((node) => node.className),
      clipped: el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth,
    };
  });
  expect(bounds.width).toBeLessThanOrEqual(340);
  expect(bounds.above).toBe(true);
  expect(bounds.covered).toEqual([]);
  expect(bounds.clipped).toBe(false);
}

test("play, inspect a position, sell, withdraw and return", async ({ page, hasTouch }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?fake=live");
  await expect(page.getByText("Practice feed")).toBeVisible();
  await play(page);
  await expect(page.locator(".balance")).toHaveText("1,000.00 DEW");
  await page.getByRole("button", { name: "50", exact: true }).click();
  await page.getByRole("button", { name: /It will shake/ }).click();
  const plant = page.getByRole("button", { name: /you · Storm/ });
  const card = page.locator(".specimen");
  if (!hasTouch) {
    const bot = page.locator(".plant:not(.own)").first();
    const label = bot.locator("b");
    const color = await label.evaluate((el) => getComputedStyle(el).backgroundColor);
    await bot.hover();
    await expect(label).not.toHaveCSS("background-color", color);
    await expect(card).toHaveCount(0);
  }
  const activate = () => (hasTouch ? plant.tap() : plant.click());
  await activate();
  await expect(page.getByText(/View owner/)).toBeVisible();
  await expect(card).toContainText("prac…yer");
  await checkOwnerCard(page);
  await activate();
  await expect(card).toHaveCount(0);
  await plant.press("Enter");
  await checkOwnerCard(page);
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await activate();
  await page.locator(".ruler").click();
  await expect(card).toHaveCount(0);
  await page.getByRole("button", { name: /Sell/ }).first().click();
  await expect(page.getByText(/Sold/)).toBeVisible();
  await page.getByRole("button", { name: "Take your DEW home" }).click();
  await page.getByLabel("Solana address").fill("11111111111111111111111111111111");
  await page.getByLabel("DEW amount").fill("20");
  await page.getByRole("button", { name: /Send DEW/ }).click();
  await expect(page.getByText(/20\.00\sDEW sent/)).toBeVisible();
  await page.getByRole("button", { name: "Close menu" }).click();
  await expect(page.locator(".balance")).toBeFocused();
  await expect(page.locator(".balance")).toBeVisible();
  await expect(page.locator(".order.storm")).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  expect(errors).toEqual([]);
});

test("the outer plants keep owner details clear of the result", async ({ page }) => {
  await page.goto("/?fake=result");
  await play(page);
  await expect(page.locator(".scene .result")).toBeVisible();
  const plants = page.locator(".plant");
  for (const plant of [plants.first(), plants.last()]) {
    await plant.locator("b").click();
    await checkOwnerCard(page);
    await page.getByRole("button", { name: "Close plant details" }).click();
    await expect(page.locator(".specimen")).toHaveCount(0);
  }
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
  await page.getByRole("button", { name: "Take your DEW home" }).click();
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
    await expect(page.locator("#cash button, .play")).toHaveCount(0);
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
  paused: "Price feed paused",
  locked: "Trading closed",
  drawing: "Drawing the bell",
  void: "VOID",
  result: "Storm pays [0-9]",
  recorded: "Recorded season, not live",
  unavailable: "Devnet unavailable",
};
test("the bell draws before it strikes, then a win can be copied", async ({
  page,
  context,
}, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/?fake=bell");
  await expect(page.locator(".phase")).toContainText("Trading closed");
  await expect(page.locator(".phase")).toContainText("Drawing the bell");
  await expect(page.locator(".lockLabel")).toContainText("Drawing");
  const drawing = await measure(page);
  await capture(page, info, "bell-drawing");
  await expect(page.getByText(/Storm pays [0-9]/)).toHaveCount(0);
  await expect(page.locator("[data-bolt=true]")).toHaveCount(1);
  await expect(page.locator(".bulletin")).not.toContainText("Bell struck");
  await expect(page.locator(".lockLabel")).toHaveText("Bell · 106s");
  await capture(page, info, "bell");
  await checkBoxes(page);
  await expect(page.locator("[data-bolt=true]")).toHaveCount(1);
  await expect(page.locator(".result")).toContainText("Storm pays");
  await expect(page.locator(".copyResult")).toBeVisible();
  await capture(page, info, "result-bolt");
  expect(await measure(page)).toEqual(drawing);
  await expect(page.locator(".holding")).toHaveCount(0);
  const payout = await page.locator(".result b").innerText();
  const profit = payout.match(/\((\+[\d,.]+)\)/)?.[1];
  expect(profit).toBeTruthy();
  await page.getByRole("button", { name: "Copy result" }).click();
  await expect(page.getByText("Copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `I read the storm right: ${profit} DEW on VolGarden, season 4. Guess how hard it shakes → ${new URL(page.url()).origin}`,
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
  test.setTimeout(120_000);
  const scenarios = {
    live: "Practice feed",
    main: "Practice feed",
    first: "Practice feed",
    crowd: "Practice feed",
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
  let initial: Awaited<ReturnType<ReturnType<Page["locator"]>["boundingBox"]>>;
  async function check(state: string, joined = false) {
    const key = joined ? `joined/${state}` : state;
    await checkBoxes(page);
    await capture(page, testInfo, key.replaceAll("/", "-"));
    if (!joined && state !== "recorded") {
      expect(await page.locator(".plant").count()).toBeLessThanOrEqual(4);
      await expect(page.locator(".more")).toHaveCount(0);
      await expect(page.locator(".welcome")).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".play")).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".order.calm")).toBeDisabled();
      await expect(page.locator(".order.storm")).toBeDisabled();
      const bounds = await page.locator(".play").boundingBox();
      if (!bounds) throw Error("Missing Play");
      if (!initial) initial = bounds;
      expect.soft(bounds, key).toEqual(initial);
      expect.soft(await page.evaluate(() => window.scrollY), key).toBe(0);
      return;
    }
    const baseline = "joined/live";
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
      if (state === "main") {
        await expect(page.locator(".balance")).toBeVisible();
        await check(state, true);
        return;
      }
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
  if (page.viewportSize()?.width === 390) {
    await expect(page.locator(".order small > span")).toHaveCount(2);
    for (const text of await page.locator(".order small > span").all()) {
      expect(await text.innerText()).toMatch(/^[\d,.]+ if ended now$/);
      expect(
        await text.evaluate(
          (el) =>
            el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) + 1,
        ),
      ).toBe(true);
    }
  }
  const axis = await page.locator(".ruler > svg").evaluate((svg) => {
    const ruler = svg.getBoundingClientRect();
    const axis = svg.querySelector(":scope > line, :scope > path");
    if (!axis) throw Error("Missing axis");
    const line = axis.getBoundingClientRect();
    return { left: line.left - ruler.left, right: line.right - ruler.right };
  });
  expect(Math.abs(axis.left)).toBeLessThan(0.5);
  expect(Math.abs(axis.right)).toBeLessThan(0.5);
  await expect(page.getByText("0.50 line", { exact: true })).toHaveCount(0);
  const center = await page.locator(".strikeLine").evaluate((mark) => {
    const rect = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el) throw Error(`Missing ${selector}`);
      return el.getBoundingClientRect();
    };
    const x = mark.getBoundingClientRect().left;
    return [
      rect(".ruler").left + rect(".ruler").width / 2,
      rect(".linePrice").left + rect(".linePrice").width / 2,
      (rect(".calm.order").right + rect(".storm.order").left) / 2,
    ].map((value) => Math.abs(x - value));
  });
  expect(Math.max(...center)).toBeLessThan(0.5);
});

test("buying either side keeps Sell directly below the visible orders", async ({ page }, info) => {
  await page.goto("/?fake=live");
  await play(page);
  await expect(page.locator(".balance")).toBeVisible();
  const before = await measure(page);
  await checkBoxes(page);
  expect(before.calm.x + before.calm.width).toBeLessThan(before.storm.x);
  expect(before.scrollY).toBe(0);
  for (const side of ["storm", "calm"]) {
    await page.locator(`.order.${side}`).click();
    await expect(page.getByRole("button", { name: /Sell/ })).toHaveCount(side === "storm" ? 1 : 2);
    expect(await measure(page)).toEqual(before);
    await checkBoxes(page);
    await capture(page, info, side === "storm" ? "one-position" : "two-positions");
    for (const selector of [
      "header",
      ".strip",
      ".scale",
      ".garden",
      ".orders",
      ".holding",
      ".stake",
      ".reading.now",
      ".reading.expected",
    ]) {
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

test("the proof uses local evidence, fits the screen and links to settlement", async ({
  page,
}, info) => {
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
  await expect(page.locator(".proof-intro")).toContainText(
    "replays the recorded oracle prices and recomputes returns, the bell and the payouts",
  );
  await capture(page, info, "proof", true);
  const ledger = page.getByRole("table");
  if (await ledger.isVisible()) {
    await expect(page.getByText("Trading fees, bots included")).toBeVisible();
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
    await expect(page.locator("code")).toHaveText(`python3 -I scripts/verify.py --season ${id}`);
    expect(
      await page
        .locator("code")
        .evaluate(
          (el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace === "nowrap",
        ),
    ).toBe(true);
  } else {
    await expect(page.getByText(/No verified seasons yet/)).toBeVisible();
  }
  if (info.project.name === "phone") await page.setViewportSize({ width: 360, height: 740 });
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  expect(unexpected).toEqual([]);
});

async function capture(page: Page, info: TestInfo, name: string, fullPage = false) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await info.attach(name, { contentType: "image/png", body: await page.screenshot({ fullPage }) });
}

async function checkBoxes(page: Page) {
  const violations = await page.evaluate(async () => {
    await document.fonts.ready;
    const errors: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth) errors.push("horizontal overflow");
    const nodes = [
      ...document.querySelectorAll<HTMLElement>(
        ".reading,.result h2,.plant b,.more,.ends>span,.ruler>.now,.ruler>div.expected,.linePrice,header a,header button,.play,.stake button,.order,.sale button,.copyResult",
      ),
    ].filter((el) => el.offsetWidth > 0);
    for (const [i, node] of nodes.entries()) {
      const a = node.getBoundingClientRect();
      const describe = (el: HTMLElement) => `${el.className} ${el.textContent}`;
      if (a.left < -0.5 || a.right > innerWidth + 0.5) errors.push(`outside: ${describe(node)}`);
      if (node.matches("button,a") && (a.width < 44 || a.height < 44))
        errors.push(`small: ${describe(node)}`);
      const style = getComputedStyle(node);
      if (
        (style.overflowX !== "visible" && node.scrollWidth > node.clientWidth + 1) ||
        (style.overflowY !== "visible" && node.scrollHeight > node.clientHeight + 1)
      )
        errors.push(`clipped: ${describe(node)}`);
      if (node.matches(".plant b") && a.height > parseFloat(style.lineHeight) + 7)
        errors.push(`wrapped: ${describe(node)}`);
      for (const other of nodes.slice(i + 1)) {
        const b = other.getBoundingClientRect();
        if (
          a.left < b.right - 0.5 &&
          b.left < a.right - 0.5 &&
          a.top < b.bottom - 0.5 &&
          b.top < a.bottom - 0.5
        )
          errors.push(`${describe(node)} overlaps ${describe(other)}`);
      }
    }
    return errors;
  });
  expect(violations).toEqual([]);
}

test("the drawer follows deep links and returns focus", async ({ page }, info) => {
  await page.goto("/?fake=live");
  await play(page);
  await expect(page.locator(".balance")).toBeVisible();
  const opener = page.locator("header .menu:visible,header .wide:visible").first();
  await opener.focus();
  await opener.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("tab", { name: "How it works" })).toBeFocused();
  await capture(page, info, "guide");
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("table")).toBeVisible();
  await capture(page, info, "leaderboard");
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  for (const hash of ["cash", "leaderboard", "guide"]) {
    await page.goto(`/?fake=live#${hash}`);
    await expect(dialog.locator("[aria-selected=true]")).toHaveAttribute("aria-controls", hash);
    await expect(dialog.locator("[aria-selected=true]")).toBeFocused();
    if (hash === "cash") {
      await expect(page.getByLabel("Solana address")).toBeVisible();
      await capture(page, info, "withdraw");
    }
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  }
});

test("fits the garden at the other target sizes", async ({ page }, info) => {
  await page.goto("/?fake=crowd");
  await play(page);
  await page.locator(".order.calm").click();
  await page.locator(".order.storm").click();
  await expect(page.locator(".sale button")).toHaveCount(2);
  for (const [width, height] of [
    [360, 740],
    [768, 1024],
    [1024, 768],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(page.locator(".plant")).toHaveCount(width < 700 ? 4 : 8);
    await capture(page, info, `crowd-${width}`);
    await checkBoxes(page);
  }
});

declare global {
  interface Window {
    gardenStates: { at: number; paper: boolean; win: string | null; animating: boolean }[];
  }
}

async function recordGarden(page: Page) {
  await page.addInitScript(() => {
    window.gardenStates = [];
    new MutationObserver((mutations) => {
      const market = document.querySelector(".market");
      const canvas = document.querySelector(".scene canvas");
      if (!market || !canvas) return;
      let paper = market.classList.contains("paper");
      let win = canvas.getAttribute("data-win");
      let animating = canvas.getAttribute("data-animating") === "true";
      // Reconstruct intermediate states even when several writes share a callback.
      const batch = [{ paper, win, animating }];
      for (const { target, attributeName, oldValue } of mutations.reverse()) {
        if (target === market && attributeName === "class")
          paper = oldValue?.split(/\s+/).includes("paper") ?? false;
        else if (target === canvas && attributeName === "data-win") win = oldValue;
        else if (target === canvas && attributeName === "data-animating")
          animating = oldValue === "true";
        else continue;
        batch.push({ paper, win, animating });
      }
      for (const state of batch.reverse()) {
        const last = window.gardenStates.at(-1);
        if (!last && state.win === null && !state.paper && !state.animating) continue;
        if (
          last?.paper !== state.paper ||
          last.win !== state.win ||
          last.animating !== state.animating
        )
          window.gardenStates.push({ at: performance.now(), ...state });
      }
    }).observe(document, {
      subtree: true,
      childList: true,
      attributeFilter: ["class", "data-win", "data-animating"],
      attributeOldValue: true,
    });
  });
}

for (const [mode, effect] of [
  ["storm-win", "storm"],
  ["calm-win", "calm"],
  ["both-win", "both"],
  ["loss", ""],
] as const) {
  test(`shows ${mode} once, after the paper flash, and keeps the plant after harvest`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await recordGarden(page);
    await page.goto(`/?fake=${mode}`);
    const canvas = page.locator(".scene canvas");
    await expect(page.locator(".plant.own")).toHaveCount(effect === "both" ? 2 : 1);
    // Time the in-flight screenshot from the recorded start, even if the driver was busy.
    await page.waitForFunction(
      (effect) => {
        const states = window.gardenStates;
        if (!effect) return states.some((s, i) => !s.paper && states[i - 1]?.paper);
        const start = states.find((s) => s.win === effect);
        return start && performance.now() - start.at >= (effect === "calm" ? 550 : 1200);
      },
      effect,
      { polling: "raf", timeout: 8000 },
    );
    await expect(page.locator(".result b")).toContainText(effect ? "+" : "−");
    await capture(page, info, mode);
    await expect(page.locator(".result b")).toContainText("Your season", { timeout: 8000 });
    await expect(page.locator(".plant.own")).toHaveCount(effect === "both" ? 2 : 1);
    await expect(canvas).toHaveAttribute("data-animating", "false");
    await expect(canvas).toHaveAttribute("data-win", effect);
    await capture(page, info, `${mode}-settled`);
    const states = await page.evaluate(() => window.gardenStates);
    const changes = states.filter(
      (s, i) => s.paper !== states[i - 1]?.paper || s.win !== states[i - 1]?.win,
    );
    expect(changes.map(({ paper, win }) => ({ paper, win }))).toEqual([
      { paper: false, win: "" },
      { paper: true, win: "" },
      { paper: false, win: "" },
      ...(effect ? [{ paper: false, win: effect }] : []),
    ]);
    if (effect)
      expect(states).toContainEqual(expect.objectContaining({ win: effect, animating: true }));
    await page.locator(".order.calm").click();
    await expect(page.locator(".phase")).toContainText("Trading open");
    await expect(canvas).toHaveAttribute("data-win", "");
  });
}

test("reduced motion goes straight to the cactus in bloom", async ({ page }) => {
  await recordGarden(page);
  await page.goto("/?fake=calm-win");
  await expect(page.locator("canvas")).toHaveAttribute("data-win", "calm", { timeout: 8000 });
  await expect(page.locator("canvas")).toHaveAttribute("data-animating", "false");
  const states = await page.evaluate(() => window.gardenStates);
  expect(states.filter((s) => s.paper || s.animating)).toEqual([]);
});

async function timePaints(page: Page) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // Time actual paint callbacks, excluding RAF polls that received no new data.
  await page.addInitScript(() => {
    const schedule = window.requestAnimationFrame.bind(window);
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    let painted = false;
    CanvasRenderingContext2D.prototype.drawImage = new Proxy(draw, {
      apply(target, context, args) {
        if (context.canvas.isConnected) painted = true;
        return Reflect.apply(target, context, args);
      },
    });
    window.requestAnimationFrame = (callback) =>
      schedule((time) => {
        painted = false;
        const start = performance.now();
        callback(time);
        if (painted) {
          const duration = performance.now() - start;
          performance.measure("storm-frame", { start, duration });
          const canvas = document.querySelector("canvas");
          if (canvas?.dataset.animating === "true")
            performance.measure(canvas.dataset.win ? "petals" : "growth", { start, duration });
        }
      });
  });
}

test("times visible storm frames with the cached landscape", async ({ page }, info) => {
  await timePaints(page);
  await page.goto("/?fake=storm");
  await play(page);
  await expect(page.locator(".balance")).toBeVisible();
  await expect(page.locator(".plant").first()).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  for (const rate of [1, 4]) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    await page.evaluate(() => performance.clearMeasures("storm-frame"));
    const frames = await page.evaluate(async () => {
      while (performance.getEntriesByName("storm-frame").length < 25)
        await new Promise((resolve) => setTimeout(resolve, 150));
      return performance
        .getEntriesByName("storm-frame")
        .map((e) => e.duration)
        .sort((a, b) => a - b);
    });
    await info.attach(`storm-frame-ms-${rate}x.json`, {
      contentType: "application/json",
      body: JSON.stringify(frames),
    });
    expect.soft(frames[Math.floor(frames.length * 0.95)]).toBeLessThan(rate === 1 ? 4 : 8);
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
});

for (const rate of [1, 4]) {
  test(`times a full bush growing and petals falling at ${rate}x CPU`, async ({ page }, info) => {
    await timePaints(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    for (const effect of ["growth", "petals"]) {
      if (effect === "growth") {
        await page.goto("/?fake=storm");
        await play(page);
        await page.getByRole("button", { name: "Max", exact: true }).click();
        await page.evaluate(() => performance.clearMeasures("growth"));
        await page.locator(".order.storm").click();
        await expect(page.locator(".plant.own")).toBeVisible();
      } else {
        await page.goto("/?fake=storm-win");
        await expect(page.locator("canvas")).toHaveAttribute("data-win", "storm", {
          timeout: 8000,
        });
      }
      // timePaints keeps the evidence of an animated frame after growth has ended.
      await page.waitForFunction((name) => performance.getEntriesByName(name).length > 0, effect);
      await expect(page.locator("canvas")).toHaveAttribute("data-animating", "false");
      const frames = await page.evaluate(
        (name) =>
          performance
            .getEntriesByName(name)
            .map((e) => e.duration)
            .sort((a, b) => a - b),
        effect,
      );
      await info.attach(`${effect}-frame-ms-${rate}x.json`, {
        contentType: "application/json",
        body: JSON.stringify(frames),
      });
      expect.soft(frames.length).toBeGreaterThan(effect === "growth" ? 10 : 30);
      expect.soft(frames[Math.floor(frames.length * 0.95)]).toBeLessThan(rate === 1 ? 4 : 8);
    }
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  });
}

test.describe("Final audit", () => {
  test.beforeEach(async ({ page }, info) => {
    if (info.project.name === "phone") await page.setViewportSize({ width: 360, height: 740 });
  });
  for (const [mode, message] of [
    ["expired", "Order expired"],
    ["late-fill", "Buy confirmed in season 2, quoted for 1"],
  ]) {
    test(`FINAL-04 reports ${mode} without a normal buy receipt`, async ({ page }) => {
      await page.goto(`/?fake=${mode}`);
      await play(page);
      await page.locator(".order.storm").click();
      await expect(page.locator(".tradeNote [role=alert]")).toContainText(message);
      await expect(page.locator(".balance")).toHaveText(
        mode === "expired" ? "1,000.00 DEW" : "990.00 DEW",
      );
      await checkBoxes(page);
    });
  }

  test("FINAL-05 paid withdrawal can retry just the return", async ({ page }) => {
    await page.goto("/?fake=return-failed");
    await play(page);
    await expect(page.locator(".balance")).toHaveText("1,000.00 DEW");
    await page.getByRole("button", { name: "Take your DEW home" }).click();
    await page.getByLabel("Solana address").fill("11111111111111111111111111111111");
    await page.getByLabel("DEW amount").fill("20");
    await page.getByRole("button", { name: "Send DEW" }).click();
    await expect(page.locator(".payment")).toContainText("20.00 DEW sent");
    await expect(page.locator(".cashStatus")).toContainText("DEW delivered. Return pending.");
    await page.getByRole("button", { name: "Retry return" }).click();
    await expect(page.locator(".balance")).toHaveText("980.00 DEW");
    await expect(page.locator(".payment")).toContainText("20.00 DEW sent");
  });

  test("FINAL-06 a sale in another tab cannot win at settlement", async ({ page }) => {
    await recordGarden(page);
    await page.goto("/?fake=sold");
    await expect(page.locator(".plant.own")).toHaveCount(1);
    await expect(page.locator(".result b")).toContainText("Your season · −9.90 DEW");
    await expect(page.locator(".garden")).toHaveAccessibleName("Positions at settlement");
    await expect(page.locator(".plant.own")).toHaveCount(0);
    expect(await page.evaluate(() => window.gardenStates.some((s) => s.win))).toBe(false);
  });

  test("FINAL-07 next line fits the ticket and matches the guide", async ({ page }) => {
    await page.goto("/?fake=result");
    await play(page);
    await expect(page.locator(".result")).toContainText("The line was 13.0.");
    await expect(page.locator(".linePrice")).toHaveText("Est. next line 4.5 bp");
    await checkBoxes(page);
    expect(
      await page
        .locator(".linePrice")
        .evaluate(
          (el) => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)),
        ),
    ).toBe(true);
    await page.locator("header .menu:visible,header .wide:visible").first().click();
    await expect(page.locator("#guide")).toContainText("Estimated next line · 4.5 bp");
    await expect(page.locator("#guide")).toContainText("positions held at settlement");
    await page.keyboard.press("Escape");
    await page.locator(".order.storm").click();
    await expect(page.locator(".phase")).toHaveText("Trading open");
    await expect(page.locator(".linePrice")).toHaveText("4.5 bp pays 0.50 each");
  });

  test("FINAL-08 sequential total keeps both immediate sale prices", async ({ page }) => {
    await page.goto("/?fake=dual");
    await play(page);
    await page.getByRole("button", { name: "250", exact: true }).click();
    await page.locator(".order.storm").click();
    await page.locator(".order.calm").click();
    await expect(page.locator(".holding b")).toContainText("480.19 DEW");
    await expect(page.locator(".holding")).toContainText("P&L −19.80");
    await expect(page.locator(".sale button")).toHaveCount(2);
    await checkBoxes(page);
    await page.locator(".sale button").first().click();
    await page.locator(".sale button").last().click();
    await expect(page.locator(".balance")).toHaveText("980.19 DEW");
  });

  test("FINAL-09 open rankings switch to settled P&L with the result", async ({ page }) => {
    await page.goto("/?fake=loss#leaderboard");
    const board = page.locator("#leaderboard");
    await expect(board.locator("thead")).toContainText("P&L at pool price");
    await expect(board).toContainText("Storm paid", { timeout: 8000 });
    await expect(board.locator("thead")).toContainText("Settled P&L");
    await expect(board.locator("tr").filter({ hasText: "you" }).locator("td.loss")).toBeVisible();
  });

  test("FINAL-15 unidentified owners stay pending through roster recovery", async ({ page }) => {
    await page.goto("/?fake=recovering#leaderboard");
    await expect(page.locator("#leaderboard tbody")).toContainText("Checking…");
    await expect(page.locator(".plant b").first()).toHaveText("Checking…");
    await expect(page.locator("#leaderboard tbody")).toContainText("Aster · bot");
    await expect(page.locator(".plant b").first()).toContainText("· bot");
  });
});
