import { GameError } from "@volgarden/application";

type Failure =
  "snapshot_failed" | "step_failed" | "request_failed" | "keeper_retry" | "bot_deferred";
type Action =
  | "snapshot"
  | "step"
  | "request"
  | "join"
  | "rejoin"
  | "withdraw"
  | "trade"
  | "ring"
  | "void"
  | "harvest"
  | "repair";
type Success = "player_joined" | "bot_joined" | "crank_repaired" | "transaction_confirmed";
export type Entry =
  | { event: Failure; action: Action; season_id: string | null; reason: string; signature?: string }
  | { event: Success; action: Action; season_id: string | null; signature: string }
  | {
      event: "season_settled";
      season_id: string;
      storm_ppm: number;
      void: boolean;
      void_reason: number;
    };
export type Log = (entry: Entry) => void;

const identifier = /^[A-Z][A-Za-z0-9_]{0,31}$/;

// Only select numeric status fields. Kit's context may also contain headers and RPC logs.
export function reason(error: unknown): string {
  if (error instanceof GameError) return identifier.test(error.code) ? error.code : "GameError";
  if (!error || typeof error !== "object") return "Unknown";
  const { status, statusCode, context, code } = error as {
    status?: unknown;
    statusCode?: unknown;
    context?: { statusCode?: unknown; __code?: unknown };
    code?: unknown;
  };
  const http = context?.statusCode ?? statusCode ?? status;
  if (typeof http === "number" && Number.isInteger(http) && http >= 100 && http <= 599)
    return `HTTP ${http}`;
  const rpc = context?.__code ?? code;
  if (typeof rpc === "number" && Number.isSafeInteger(rpc) && rpc < 0) return `RPC ${rpc}`;
  if (
    code === "ETIMEDOUT" ||
    (error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.message === "Transaction timed out" ||
        error.message === "Confirmation timed out"))
  )
    return "timeout";
  if (!(error instanceof Error)) return "Unknown";
  const name = Object.getPrototypeOf(error)?.constructor?.name;
  return typeof name === "string" && identifier.test(name) ? name : "Error";
}

export function failure(
  event: Failure,
  action: Action,
  season: bigint | undefined,
  error: unknown,
  signature?: string,
): Entry {
  return { event, action, season_id: season?.toString() ?? null, reason: reason(error), signature };
}
