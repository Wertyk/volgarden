// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { SOL_USD, WIF } from "@volgarden/solana";
import { afterEach, expect, it, vi } from "vitest";
import ProofPage, { type Evidence, Proof, type Verified } from "./proof";

const market = "CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt";

afterEach(cleanup);

function season(id: number, slots: number[]): Verified {
  return {
    season: id,
    status: "verified",
    addresses: { market, feed: SOL_USD },
    ring: "matched",
    checked_at: "2026-12-19T10:11:12Z",
    rpc: "https://example.com",
    links: { market: "https://example.com/market", settlement: `https://example.com/tx/${id}` },
    trust: ["Oracle prices"],
    command: `python3 -I scripts/verify.py --season ${id} --save`,
    metrics: {
      crank_reads: slots.length,
      median_tick_slots: id === 1 ? 10 : 24,
      worst_tick_slots: id === 1 ? 10 : 24,
      estimated_ms_per_slot: id === 1 ? 10 : 11,
      vrf_slots: id === 1 ? 4 : null,
      trade_fee_units: "200001",
      player_network_lamports: "0",
    },
    result: { bell: 91, void_reason: id === 1 ? 0 : 1, storm_ppm: 500000 },
    inputs: {
      opening: { last_tick_at: 123 },
      ticks: slots.map((slot, i) => [slot, i, 100 + i, 123]),
    },
  };
}

it("does not claim a result without verified evidence", () => {
  render(<Proof records={[]} />);
  expect(screen.getByText(/No verified seasons yet/)).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

it("pools tick gaps without crossing seasons and excludes voids from latency", () => {
  render(<Proof records={[season(1, [1, 11, 21, 31]), season(2, [1000, 1024])]} />);
  expect(screen.getByText("Fresh readings").nextElementSibling?.textContent).toBe("6");
  expect(screen.getByText("10 slots")).toBeTruthy();
  expect(screen.getByText("24 slots")).toBeTruthy();
  expect(screen.getByText("≈ 100 ms")).toBeTruthy();
  expect(screen.getByText("≈ 264 ms")).toBeTruthy();
  expect(screen.getByText("4 slots")).toBeTruthy();
  expect(screen.getByText("0.400002 DEW")).toBeTruthy();
  expect(screen.getByText("0 SOL")).toBeTruthy();
  expect(screen.getAllByText("SOL/USD")).toHaveLength(2);
  expect(screen.getAllByRole("row")).toHaveLength(3);
  expect(screen.getByRole("link", { name: /settlement for season 2/i }).getAttribute("href")).toBe(
    "https://example.com/tx/2",
  );
  expect(screen.getByText(market).getAttribute("href")).toBe("https://example.com/market");
  expect(screen.getByText("Oracle prices")).toBeTruthy();
  expect(screen.getByText("python3 -I scripts/verify.py --season 2")).toBeTruthy();
});

it("copies the displayed verification command without saving evidence", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    const record = season(42, [1, 2]);
    record.command += " --market example";
    render(<Proof records={[record]} />);
    const command = "python3 -I scripts/verify.py --season 42 --market example";
    expect(screen.getByText(command)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Copied")).toBeTruthy();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(command);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("discloses missing observation times in bundled and legacy reports", () => {
  const files = import.meta.glob<Evidence>("../../../evidence/season-*.json", {
    eager: true,
    import: "default",
  });
  const bundled = Object.values(files).filter((r) => r.addresses.market === market);
  expect(bundled.length).toBeGreaterThan(0);
  const { rerender } = render(<ProofPage />);
  const selector = screen.getByRole("combobox") as HTMLSelectElement;
  expect(selector.options.length).toBe(bundled.length);
  const warning = /without a recorded observation time/i;
  for (const r of bundled) {
    const option = Array.from(selector.options).find((o) => o.text === `№ ${r.season}`);
    fireEvent.change(selector, { target: { value: option?.value } });
    expect(screen.getByText(r.command.replace(" --save", ""))).toBeTruthy();
    if (r.status === "verified") {
      expect(screen.queryAllByText(warning)).toHaveLength(
        r.inputs.opening.last_tick_at == null ? 1 : 0,
      );
    }
  }
  const legacy = season(1, []);
  legacy.inputs.opening = {};
  rerender(<Proof records={[legacy]} />);
  expect(screen.getAllByText(warning)).toHaveLength(1);
  legacy.trust.push("Legacy opening without a recorded observation time");
  rerender(<Proof records={[legacy]} />);
  expect(screen.getAllByText(warning)).toHaveLength(1);
});

it("shows failed checks, ring outcomes and UTC times outside verified totals", () => {
  const { inputs, result, metrics, ...shared } = season(3, [0, 900]);
  const failure: Evidence = {
    ...shared,
    status: "mismatch",
    ring: "mismatch",
    mismatches: ["Market.k differs"],
  };
  const old = { ...season(2, []), ring: "overwritten" as const, checked_at: undefined };
  const { rerender } = render(<Proof records={[failure, old, season(1, [1, 11])]} />);
  const rows = screen.getAllByRole("row");
  expect(rows).toHaveLength(4);
  expect(rows[1].textContent).toMatch(/Failed.*Market.k differs/i);
  expect(rows[1].textContent).toMatch(/ring mismatch/i);
  expect(rows[2].textContent).toMatch(/ring overwritten/i);
  expect(rows[2].textContent).toMatch(/check time unavailable/i);
  expect(rows[3].textContent).toMatch(/ring matched/i);
  expect(rows[3].textContent).toContain("2026-12-19 10:11:12 UTC");
  expect(screen.getByText("0.400002 DEW")).toBeTruthy();
  rerender(<Proof records={[failure]} />);
  expect(screen.getByText(/Failed/)).toBeTruthy();
  expect(screen.getByText("0 DEW")).toBeTruthy();
});

it("filters other markets and labels each trace by its feed", () => {
  const other = season(9, [1, 200]);
  other.addresses.market = "other";
  const wif = season(2, [1, 5]);
  wif.addresses.feed = WIF;
  const unknown = season(1, [1, 5]);
  unknown.addresses.feed = "Abcd123456789xyzZ";
  render(<Proof records={[other, wif, unknown]} />);
  expect(screen.getAllByRole("row")).toHaveLength(3);
  expect(document.body.textContent).not.toContain("SOL/USD");
  expect(screen.getByText("Cy6K…8A7x")).toBeTruthy();
  expect(screen.getByText("Abcd…xyzZ")).toBeTruthy();
  expect(screen.getByText("0.400002 DEW")).toBeTruthy();
});

it("keeps labelled gaps, VRF and payout visible on phones", () => {
  render(<Proof records={[season(1, [1, 11])]} />);
  const style = document.createElement("style");
  document.head.append(style);
  try {
    // jsdom does not evaluate media queries. Apply the phone rules directly.
    style.textContent = readFileSync(join(import.meta.dirname, "proof.css"), "utf8");
    const phone = Array.from(style.sheet?.cssRules ?? [])
      .filter((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule)
      .flatMap((rule) => Array.from(rule.cssRules, (r) => r.cssText));
    style.textContent += phone.join("\n");
    const row = screen.getAllByRole("row").at(-1) as HTMLElement;
    expect(getComputedStyle(row).display).toBe("grid");
    for (const [label, value] of [
      ["Tick slots", "10 / 10"],
      ["VRF slots", "4"],
      ["Calm / Storm DEW per share", "0.5 / 0.5"],
    ]) {
      const cell = within(row).getByText(value);
      expect(getComputedStyle(cell).display).not.toBe("none");
      expect(cell.dataset.label).toContain(label);
    }
  } finally {
    style.remove();
  }
});

it("FINAL-12 distinguishes the recorded prices from the calculations and lists report trust", () => {
  const record = season(496, [1, 11]);
  record.trust.push("Opening rate, fee, memory, multiplier and seed");
  render(<Proof records={[record]} />);
  expect(document.querySelector(".proof-intro")?.textContent).toContain(
    "replays the recorded oracle prices and recomputes returns, the bell and the payouts",
  );
  expect(screen.getByText(record.trust[1])).toBeTruthy();
});
it("FINAL-15 includes bot fees in the trading total label", () => {
  render(<Proof records={[season(496, [1, 11])]} />);
  expect(screen.getByText("Trading fees, bots included").nextElementSibling?.textContent).toBe(
    "0.200001\u00a0DEW",
  );
});
