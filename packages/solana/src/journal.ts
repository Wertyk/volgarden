import type { CashJournal, CashState } from "@volgarden/application";
import type { GardenConfig } from "./config";

interface StringStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function cashJournal(storage: StringStore, c: GardenConfig, owner: string): CashJournal {
  const key = `volgarden:cash:${c.market}:${owner}`;
  return {
    load() {
      const raw = storage.getItem(key);
      if (raw === null) return;
      const state: CashState = JSON.parse(raw, (name, value: unknown) => {
        if (
          typeof value === "string" &&
          ["amount", "lastValidBlockHeight", "balanceBeforeSend"].includes(name)
        )
          return BigInt(value);
        return value;
      });
      if (
        !state ||
        state.owner !== owner ||
        typeof state.id !== "string" ||
        !state.id ||
        [state.completedIds, state.usedBlockhashes].some(
          (list) =>
            list !== undefined &&
            (!Array.isArray(list) || list.some((id) => typeof id !== "string")),
        ) ||
        !state.destination ||
        typeof state.amount !== "bigint" ||
        typeof state.rejoin !== "boolean" ||
        !["harvest", "exit", "waiting", "withdraw", "rejoin", "done"].includes(state.stage) ||
        (state.pending &&
          (!state.pending.signature ||
            typeof state.pending.lastValidBlockHeight !== "bigint" ||
            !["exit", "withdraw"].includes(state.stage)))
      )
        throw Error("Invalid cash-out record");
      return state;
    },
    save(state) {
      if (state.owner !== owner) throw Error("Withdrawal owner mismatch");
      storage.setItem(
        key,
        JSON.stringify(state, (_, value: unknown) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      );
    },
  };
}
