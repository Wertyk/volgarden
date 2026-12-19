import { hasPosition, MIN_TRADE } from "@volgarden/domain";
import { type Bot, Breeze, Contrarian, Meteorologist, Momentum, RunBots } from "./bots";
import { RunKeeper } from "./keeper";
import { type Game, GameError, type Log, type Random, type Snapshot } from "./ports";

const strategies = { Breeze, Momentum, Contrarian, Meteorologist };
interface Resident extends Bot {
  name: string;
  generation: number;
}
interface Services extends Game {
  log: Log;
  random: Random;
  derive(name: string, generation: number): Promise<string>;
  join(owner: string): Promise<void>;
  changed(): void;
}

export class RunGarden {
  private readonly keeper: RunKeeper;
  private readonly bots: RunBots;
  private retired: { name: string; owner: string }[] = [];
  private count = 0;
  private refreshAt = 0;
  private refreshing = false;
  private constructor(
    private game: Services,
    private roster: Resident[],
  ) {
    this.keeper = new RunKeeper(game);
    this.bots = new RunBots(game, roster);
  }
  static async create(game: Services) {
    const roster = await Promise.all(
      Object.entries(strategies).map(async ([name, strategy]) => ({
        owner: await game.derive(name, 0),
        name,
        strategy,
        generation: 0,
      })),
    );
    return new RunGarden(game, roster);
  }
  labels() {
    // Retired bots remain visible in lifetime rankings.
    return [...this.roster.map(({ name, owner }) => ({ name, owner })), ...this.retired];
  }
  visitors(count: number) {
    this.count = count;
    if (!count) this.bots.stop();
  }
  async step(snapshot: Snapshot) {
    const decision = await this.keeper.step(snapshot);
    // After each mutation wait for another snapshot. A slow join never locks the keeper.
    if (decision !== "idle" || !this.count || this.refreshing) return;
    if (this.game.clock.nowMs() >= this.refreshAt) {
      this.refreshing = true;
      try {
        for (const bot of this.roster) {
          if (!this.count) break;
          try {
            await this.ensure(bot);
          } catch (error) {
            this.game.log.warn("Bot registration deferred.", {
              action: "join",
              seasonId: snapshot.market.seasonId,
              error,
            });
          }
        }
      } finally {
        this.refreshAt = this.count ? this.game.clock.nowMs() + 15000 : 0;
        this.refreshing = false;
      }
      return;
    }
    const trade = await this.bots.step(snapshot.market, this.count);
    if (trade && !trade.ok) {
      this.game.log.warn("Bot trade refused.", {
        action: "trade",
        seasonId: snapshot.market.seasonId,
        error: new GameError(trade.error),
      });
    }
  }
  private async ensure(bot: Resident) {
    // Walk the same sequence on every cold start. A position may still pay
    // out, so its owner stays active until the keeper has harvested it.
    while (this.count) {
      const location = await this.game.store.locate(bot.owner);
      if (!this.count) return;
      if (location.where === "missing") return this.game.join(bot.owner);
      if (
        location.where !== "rollup" ||
        location.player.balance >= MIN_TRADE ||
        hasPosition(location.player)
      )
        return;
      const generation = bot.generation + 1;
      const owner = await this.game.derive(bot.name, generation);
      this.retired.push({ name: bot.name, owner: bot.owner });
      bot.generation = generation;
      bot.owner = owner;
      this.bots.replace(this.roster);
      this.game.changed();
    }
  }
}
