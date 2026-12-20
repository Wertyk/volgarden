import {
  SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
} from "@solana/kit";
import { GameError } from "@volgarden/application";
import * as solana from "@volgarden/solana";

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

// GameError also accepts arbitrary strings. Admit only local reasons and generated program names.
const gameReasons = new Set([
  "BotGrantTooSmall",
  "DestinationUnavailable",
  "InvalidMarket",
  "InvalidPlayer",
  "InvalidSlippage",
  "SeasonChanged",
  "destination",
]);
for (const [key, code] of Object.entries(solana)) {
  if (!key.startsWith("VOLGARDEN_ERROR__") || typeof code !== "number") continue;
  const name = solana.programError({ code });
  if (name) gameReasons.add(name);
}
const namedErrors = new Set([
  "Duplicate",
  "InvalidConfig",
  "JoinPending",
  "Limited",
  "LowSponsorBalance",
  "Refused",
]);
const networkCodes = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_SOCKET",
]);
const timeouts = new Set([
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);
// The adapters still throw plain Errors for these local deadlines and refusals.
const localReasons = new Map([
  ["RPC read timed out", "timeout"],
  ["Transaction timed out", "timeout"],
  ["Confirmation timed out", "timeout"],
  ["Confirmation timed out. Resume to check again.", "timeout"],
  ["Bot order expired", "order_expired"],
  ["Transaction failed", "transaction_failed"],
]);

interface FailureDetails {
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  context?: { statusCode?: unknown; __code?: unknown; code?: unknown };
  InstructionError?: unknown;
  cause?: unknown;
}

function errorClass(error: Error): string {
  const prototype = Object.getPrototypeOf(error);
  const ctor = prototype?.constructor;
  if (typeof ctor !== "function" || ctor.prototype !== prototype) return "Error";
  const name = ctor.name;
  return typeof name === "string" && /^[A-Z][A-Za-z0-9]{0,30}$/.test(name) ? name : "Error";
}

function knownReason(error: FailureDetails): string | undefined {
  const { code, context, InstructionError } = error;
  if (typeof code === "string") {
    if (error instanceof GameError) return gameReasons.has(code) ? code : undefined;
    if (timeouts.has(code)) return "timeout";
    if (code === "ABORT_ERR" || code === "UND_ERR_ABORTED") return "aborted";
    if (networkCodes.has(code)) return `network_${code}`;
  }
  if (
    context?.__code === SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED ||
    context?.__code === SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND
  )
    return "transaction_expired";
  const http = context?.statusCode ?? error.statusCode ?? error.status;
  if (typeof http === "number" && Number.isInteger(http) && http >= 100 && http <= 599)
    return `http_${http}`;
  if (context?.__code === SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)
    return solana.programError({ code: context.code });
  if (Array.isArray(InstructionError))
    return solana.programError({ Custom: InstructionError[1]?.Custom });
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "timeout";
    if (error.name === "AbortError") return "aborted";
    const name = errorClass(error);
    if (namedErrors.has(name)) return name;
    if (name === "Error") return localReasons.get(error.message);
  }
}

export function reason(error: unknown): string {
  try {
    const seen = new Set<object>();
    let rpc: string | undefined;
    let current = error;
    while (current && typeof current === "object" && !seen.has(current) && seen.size < 16) {
      seen.add(current);
      const details: FailureDetails = current;
      // Kit puts arbitrary RPC data in context and the actual preflight refusal in cause.
      const code = details.context?.__code ?? details.code;
      if (typeof code === "number" && Number.isInteger(code) && code >= -99999 && code < 0) {
        rpc = `rpc_${code}`;
      } else {
        const known = knownReason(details);
        if (known) return known;
      }
      current = details.cause;
    }
    if (rpc) return rpc;
    return error instanceof Error ? `unexpected_${errorClass(error)}` : "unexpected_NonError";
  } catch {
    // Even property access on a thrown object can fail.
    return "unexpected_Error";
  }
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
