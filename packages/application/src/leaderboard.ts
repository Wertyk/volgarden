import { hasPosition, type MarketView, positionValue } from "@volgarden/domain";
import type { PlayerStore } from "./ports";

export class Leaderboard {
  constructor(
    private readonly store: PlayerStore,
    private readonly bots: ReadonlySet<string>,
  ) {}
  async run(m: MarketView, seasonId = m.seasonId) {
    const rows = (await this.store.leaderboard()).map((p) => {
      const settled = m.results.find((r) => r.seasonId === p.seasonId);
      const value = hasPosition(p) ? positionValue(p, settled?.stormPpm ?? m) : 0n;
      const seasonPnl = p.proceeds + value - p.invested;
      // Re-entry retains the profit already booked at the previous full sale.
      const totalPnl = p.pnl + (hasPosition(p) ? seasonPnl - p.realized : 0n);
      return {
        owner: p.owner,
        seasonId: p.seasonId,
        bot: this.bots.has(p.owner),
        seasonPnl,
        totalPnl,
      };
    });
    const rank =
      (key: "seasonPnl" | "totalPnl") => (a: (typeof rows)[number], b: (typeof rows)[number]) =>
        a[key] === b[key] ? a.owner.localeCompare(b.owner) : a[key] > b[key] ? -1 : 1;
    return {
      season: rows
        .filter((r) => r.seasonId === seasonId && seasonId !== 0n)
        .sort(rank("seasonPnl")),
      total: rows.sort(rank("totalPnl")),
    };
  }
}
