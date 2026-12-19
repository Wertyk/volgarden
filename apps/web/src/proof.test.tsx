// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { type Evidence, Proof } from "./proof";

afterEach(cleanup);

function season(id: number, slots: number[]): Evidence {
  return {
    season: id,
    status: "verified",
    addresses: { market: "sample-market" },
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
    inputs: { ticks: slots.map((slot, i) => [slot, i, 100 + i, 123]) },
  };
}

it("does not claim a result without verified evidence", () => {
  render(<Proof records={[{ ...season(9, []), status: "failed" }]} />);
  expect(screen.getByText(/No verified seasons yet/)).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

it("pools tick gaps without crossing seasons and excludes voids from latency", () => {
  render(<Proof records={[season(1, [1, 11, 21, 31]), season(2, [1000, 1024])]} />);
  expect(screen.getByText("10 slots")).toBeTruthy();
  expect(screen.getByText("24 slots")).toBeTruthy();
  expect(screen.getByText("≈ 100 ms")).toBeTruthy();
  expect(screen.getByText("≈ 264 ms")).toBeTruthy();
  expect(screen.getByText("4 slots")).toBeTruthy();
  expect(screen.getByText("0.400002 DEW")).toBeTruthy();
  expect(screen.getByText("0 SOL")).toBeTruthy();
  expect(screen.getAllByRole("row")).toHaveLength(3);
  expect(screen.getByRole("link", { name: /settlement for season 2/i }).getAttribute("href")).toBe(
    "https://example.com/tx/2",
  );
  expect(screen.getByText("sample-market").getAttribute("href")).toBe("https://example.com/market");
  expect(screen.getByText("Oracle prices")).toBeTruthy();
  expect(screen.getByText("python3 -I scripts/verify.py --season 2 --save")).toBeTruthy();
});
