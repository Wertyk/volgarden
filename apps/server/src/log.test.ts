import {
  getSolanaErrorFromJsonRpcError,
  SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED,
  SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
} from "@solana/kit";
import { GameError } from "@volgarden/application";
import { VOLGARDEN_ERROR__TRADING_CLOSED } from "@volgarden/solana";
import { expect, it } from "vitest";
import { InvalidConfig } from "./config";
import { Refused } from "./cosign";
import { failure, reason } from "./log";
import { Duplicate, JoinPending, Limited, LowSponsorBalance } from "./sponsor";

function fetchFailure(code: string) {
  return new TypeError("fetch failed", {
    cause: Object.assign(Error("connect failed"), { code, syscall: "connect" }),
  });
}

it.each([
  new DOMException("deadline", "TimeoutError"),
  fetchFailure("ETIMEDOUT"),
  fetchFailure("UND_ERR_CONNECT_TIMEOUT"),
  fetchFailure("UND_ERR_HEADERS_TIMEOUT"),
  fetchFailure("UND_ERR_BODY_TIMEOUT"),
  Error("RPC read timed out"),
  Error("Transaction timed out"),
  Error("Confirmation timed out"),
  Error("Confirmation timed out. Resume to check again."),
])("recognizes timeout %#", (error) => {
  expect(reason(error)).toBe("timeout");
});

it("distinguishes cancellation from a missed deadline", () => {
  expect(reason(new DOMException("cancelled", "AbortError"))).toBe("aborted");
  expect(reason(Object.assign(Error(), { code: "ABORT_ERR" }))).toBe("aborted");
  expect(reason(fetchFailure("UND_ERR_ABORTED"))).toBe("aborted");
});

it.each([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_SOCKET",
])("finds %s under Kit and fetch wrappers", (code) => {
  const error = new SolanaError(SOLANA_ERROR__FAILED_TO_SEND_TRANSACTION, {
    cause: fetchFailure(code),
    causeMessage: "fetch failed",
    transactionPlanResult: null,
  });
  expect(reason(error)).toBe(`network_${code}`);
});

it.each([429, 503])("keeps the transport status %i", (statusCode) => {
  const cause = new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    statusCode,
    headers: new Headers(),
    message: "unavailable",
  });
  expect(reason(Error("wrapped", { cause }))).toBe(`http_${statusCode}`);
});

it("keeps the JSON-RPC code unless preflight supplies a more specific cause", () => {
  const rpc = getSolanaErrorFromJsonRpcError({ code: -32005, message: "unhealthy" });
  expect(reason(Error("wrapped", { cause: rpc }))).toBe("rpc_-32005");
  expect(reason({ code: -32602 })).toBe("rpc_-32602");
  const preflight = (err: unknown) =>
    getSolanaErrorFromJsonRpcError({ code: -32002, message: "simulation failed", data: { err } });
  expect(reason(preflight("AccountInUse"))).toBe("rpc_-32002");
  expect(reason(preflight("BlockhashNotFound"))).toBe("transaction_expired");
  const refusal = { InstructionError: [0, { Custom: VOLGARDEN_ERROR__TRADING_CLOSED }] };
  expect(reason(preflight(refusal))).toBe("TradingClosed");
  expect(reason(refusal)).toBe("TradingClosed");
});

it("does not mistake remote JSON-RPC messages or arbitrary data for local errors", () => {
  const remote = getSolanaErrorFromJsonRpcError({ code: -32602, message: "Transaction failed" });
  expect(reason(remote)).toBe("rpc_-32602");
  const unrelated = getSolanaErrorFromJsonRpcError({
    code: -32005,
    message: "unhealthy",
    data: { code: VOLGARDEN_ERROR__TRADING_CLOSED, statusCode: 503 },
  });
  expect(reason(unrelated)).toBe("rpc_-32005");
});

it("separates transaction expiry, failed execution and the bot's pre-send cutoff", () => {
  const expired = new SolanaError(SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED, {
    currentBlockHeight: 121n,
    lastValidBlockHeight: 120n,
  });
  expect(reason(expired)).toBe("transaction_expired");
  expect(reason(Error("Transaction failed"))).toBe("transaction_failed");
  expect(reason(Error("Bot order expired"))).toBe("order_expired");
});

it.each([
  "SeasonChanged",
  "TradingClosed",
  "BotGrantTooSmall",
  "InvalidPlayer",
  "CrankActive",
  "InvalidMarket",
  "InvalidSlippage",
  "DestinationUnavailable",
  "destination",
])("preserves the known game reason %s", (code) => {
  expect(reason(Error("wrapped", { cause: new GameError(code) }))).toBe(code);
});

it("preserves named server failures", () => {
  expect(reason(new Limited(1))).toBe("Limited");
  expect(reason(new LowSponsorBalance())).toBe("LowSponsorBalance");
  expect(reason(new JoinPending())).toBe("JoinPending");
  expect(reason(new Duplicate())).toBe("Duplicate");
  expect(reason(new Refused("private"))).toBe("Refused");
  expect(reason(new InvalidConfig("private"))).toBe("InvalidConfig");
});

it("uses the error class even for cyclic causes and ignores a forged name or constructor", () => {
  class DecodeError extends Error {}
  const error = new DecodeError();
  error.cause = Error("wrapped", { cause: error });
  Object.assign(error, { name: "Secret", constructor: { name: "Secret" } });
  expect(reason(error)).toBe("unexpected_DecodeError");
  expect(reason(Error("offline"))).toBe("unexpected_Error");
  expect(reason("secret")).toBe("unexpected_NonError");
  expect(reason(null)).toBe("unexpected_NonError");
  expect(reason({ name: "TypeError" })).toBe("unexpected_NonError");
});

it("rejects malformed, oversized and unknown fields without coercion", () => {
  for (const fields of [
    { status: 99 },
    { statusCode: 600 },
    { status: 429.5 },
    { context: { statusCode: "503" } },
    { code: -32005.5 },
    { context: { __code: -123456789012345 } },
    { code: "-32005" },
    { code: "ECONNRESET\n" },
    { code: "ESECRET" },
    { code: "E".repeat(100) },
  ]) {
    expect(reason(Object.assign(Error(), fields))).toBe("unexpected_Error");
  }
  for (const name of ["Bad Class", "A".repeat(64)]) {
    class Unsafe extends Error {}
    Object.defineProperty(Unsafe, "name", { value: name });
    expect(reason(new Unsafe())).toBe("unexpected_Error");
  }
  const forged = Object.create(Error.prototype);
  forged.constructor = { name: "Secret" };
  expect(reason(Object.create(forged))).toBe("unexpected_Error");
  const unreadable = Object.defineProperty(Error(), "cause", {
    get() {
      throw Error("secret");
    },
  });
  expect(reason(unreadable)).toBe("unexpected_Error");
});

it("never serializes message, URL, headers, request data, or secret cause fields", () => {
  const secret = "PrivateToken";
  const url = `https://example.invalid/?token=${secret}`;
  const cause = Object.assign(new GameError(secret), {
    url,
    headers: { authorization: secret },
    body: secret,
    address: "192.0.2.4",
    cause: secret,
  });
  const error = Object.assign(Error(`${url} ${secret}`, { cause }), { url, name: secret });
  const entries = [cause, error].map((e) => failure("bot_deferred", "trade", 7n, e));
  expect(JSON.stringify(entries)).not.toContain(secret);
  expect(entries).toEqual([
    { event: "bot_deferred", action: "trade", season_id: "7", reason: "unexpected_GameError" },
    { event: "bot_deferred", action: "trade", season_id: "7", reason: "unexpected_Error" },
  ]);
});
