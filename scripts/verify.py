#!/usr/bin/env python3
"""Independent VolGarden replay. Run from the repository root with Python 3.11+.

    python3 -I scripts/verify.py --season 5 --save
    python3 -I scripts/verify.py --last 20

Only read-only JSON-RPC calls. A cold run needs about 25 seconds per 1,200
transactions at the rate limit, plus paging, idle periods and network delays.
Exit codes: 0 verified, 1 mismatch, 2 incomplete history or usage error.
"""
import argparse
import base64
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import shlex
import sqlite3
import statistics
import struct
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import zlib

PROGRAM = "F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa"
DEFAULT_MARKET = "CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt"
DEFAULT_RPC = "https://devnet-eu.magicblock.app"
TRUST = ["Rollup transaction history and account state", "Oracle prices and publication times",
         "The program’s VRF signature check", "The background rate at opening"]
PPM = 1_000_000
BATCH = 25


class Failure(Exception):
    """The available history contradicts the protocol."""


class Incomplete(Exception):
    """We cannot reach a verdict from the available history."""


def require(condition, message):
    if not condition:
        raise Failure(message)


def equal(field, actual, expected):
    require(actual == expected, f"{field}: expected {expected}, got {actual}")


class Rpc:
    """Immutable raw transactions only. Re-read the account and signature index every run."""

    def __init__(self, url):
        self.url = url
        self.next_request = 0
        self.fetched = 0
        uid = os.getuid() if hasattr(os, "getuid") else None
        root = Path(tempfile.gettempdir()) / f"volgarden-{uid}"
        root.mkdir(mode=0o700, exist_ok=True)
        if root.is_symlink() or (uid is not None and (
                root.stat().st_uid != uid or root.stat().st_mode & 0o077)):
            raise Incomplete("unsafe temporary cache directory")
        key = hashlib.sha256(url.encode()).hexdigest()
        self.db = sqlite3.connect(root / f"{key}.sqlite")
        self.db.execute("CREATE TABLE IF NOT EXISTS tx(sig TEXT PRIMARY KEY, body BLOB)")

    def batch(self, method, params):
        calls = [dict(jsonrpc="2.0", method=method, id=i, params=p) for i, p in enumerate(params)]
        payload = json.dumps(calls if len(calls) > 1 else calls[0]).encode()
        request = urllib.request.Request(self.url, payload, {"Content-Type": "application/json"})
        for attempt in range(5):
            time.sleep(max(0, self.next_request - time.monotonic()))
            self.next_request = time.monotonic() + max(0.2, len(params) / 50)
            try:
                with urllib.request.urlopen(request, timeout=20) as response:
                    body = json.load(response)
                rows = body if isinstance(body, list) else [body]
                by_id = {}
                for row in rows:
                    if "error" in row:
                        raise Incomplete(str(row["error"]))
                    if row["id"] in by_id:
                        raise Incomplete("duplicate response ID")
                    by_id[row["id"]] = row["result"]
                results = [by_id[i] for i in range(len(calls))]
                if method == "getTransaction":
                    for p, tx in zip(params, results):
                        if not tx or not tx.get("meta") or tx["meta"].get("logMessages") is None:
                            raise Incomplete(f"missing transaction {p[0]} or logs")
                return results
            except (OSError, ValueError, KeyError, http.client.HTTPException, Incomplete) as exc:
                if attempt == 4:
                    raise Incomplete(f"{method}: {exc}") from exc
                time.sleep(2**attempt)

    def call(self, method, params):
        return self.batch(method, [params])[0]

    def transactions(self, rows):
        found = {}
        missing = []
        for row in rows:
            sig = row["signature"]
            cached = self.db.execute("SELECT body FROM tx WHERE sig=?", (sig,)).fetchone()
            if cached:
                found[sig] = json.loads(zlib.decompress(cached[0]))
            else:
                missing.append(sig)
        if missing:
            options = {"encoding": "json", "maxSupportedTransactionVersion": 1}
            fetched = self.batch("getTransaction", [[sig, options] for sig in missing])
            with self.db:
                for sig, tx in zip(missing, fetched):
                    equal("transaction signature", tx["transaction"]["signatures"][0], sig)
                    found[sig] = tx
                    blob = zlib.compress(json.dumps(tx).encode())
                    self.db.execute("INSERT OR REPLACE INTO tx VALUES (?,?)", (sig, blob))
            self.fetched += len(missing)
        return [found[row["signature"]] for row in rows]


def pages(rpc, address):
    options = {"limit": 1000}
    seen = set()
    last_slot = math.inf
    while True:
        page = rpc.call("getSignaturesForAddress", [address, options])
        if not page:
            return
        for row in page:
            if row["signature"] in seen or row["slot"] > last_slot:
                raise Incomplete(f"broken pagination at {row['signature']}")
            seen.add(row["signature"])
            last_slot = row["slot"]
        yield [row for row in page if row["err"] is None]
        options["before"] = page[-1]["signature"]


def discriminator(name):
    return hashlib.sha256(name.encode()).digest()[:8]


ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def base58(data):
    n = int.from_bytes(data, "big")
    chars = ""
    while n:
        n, index = divmod(n, 58)
        chars = ALPHABET[index] + chars
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + chars


def unbase58(chars):
    n = 0
    for char in chars:
        n = n * 58 + ALPHABET.index(char)
    zeros = len(chars) - len(chars.lstrip("1"))
    return bytes(zeros) + n.to_bytes((n.bit_length() + 7) // 8, "big")


# Zero-copy account. Eight-byte discriminator, 3 keys, 4 counters, mint,
# 8 bytes of flags/padding, then MarketState at byte 176.
class Market:
    def __init__(self, data, address):
        equal("Market size", len(data), 3816)
        equal("Market discriminator", data[:8], discriminator("account:Market"))
        self.addresses = dict(program=PROGRAM, market=address, admin=base58(data[8:40]),
                              feed=base58(data[40:72]), crank=base58(data[72:104]),
                              mint=base58(data[136:168]))
        current, self.opened = struct.unpack_from("<Qq", data, 184)
        # 88 bytes of scalar fields, Config (24), Meter (64), flags (8).
        phase = data[356]
        require(phase <= 2, "Market phase")
        self.latest = current - int(phase != 0)
        self.idle = phase == 0
        self.samples, self.attempts = struct.unpack_from("<QQ", data, 120)
        self.sum_sq = struct.unpack_from("<Q", data, 256)[0]
        self.covered = data[357]
        self.checkpoints = list(struct.iter_unpack("<qQ", data[360:2280]))
        fields = "season_id escrow storm_ppm v k open_positions bell void void_reason".split()
        self.results = [dict(zip(fields, row))
                        for row in struct.iter_unpack("<5QIBBBx", data[2280:])]

    @classmethod
    def load(cls, rpc, address):
        value = rpc.call("getAccountInfo", [address, {"encoding": "base64"}])["value"]
        if not value:
            raise Incomplete("Market account unavailable")
        equal("Market owner", value["owner"], PROGRAM)
        return cls(base64.b64decode(value["data"][0], validate=True), address)


# Borsh, little endian, no padding. Every event starts with market, at, season_id.
LAYOUTS = {
    "SeasonOpened": ("qqqII4QIq", "opened_at previous_price published_at measured_seconds "
                     "rate_window k rate seed strike_mul_ppm fee_ppm last_tick_at"),
    "Ticked": ("QBqqQ", "sample second price publish_time sum_sq"),
    "Traded": ("32sBB5Q", "owner side buy amount shares fee storm_reserve calm_reserve"),
    "BellRequested": ("Q", "attempt"),
    "SeasonSettled": ("32sB3QBBB3QI", "randomness bell v k storm_ppm void void_reason "
                      "covered_seconds samples pool escrow open_positions"),
    "Harvested": ("32s3Q", "owner storm calm payout"),
}
EVENTS = {discriminator("event:" + name): name for name in LAYOUTS}


def decode(encoded):
    try:
        data = base64.b64decode(encoded, validate=True)
        name = EVENTS[data[:8]]
        fmt, fields = LAYOUTS[name]
        # Before the tick-age rule, SeasonOpened ended at fee_ppm.
        if name == "SeasonOpened" and len(data) == struct.calcsize("<8s32sqQ" + fmt[:-1]):
            fmt = fmt[:-1]
            fields = fields.removesuffix(" last_tick_at")
        values = struct.unpack("<32sqQ" + fmt, data[8:])
    except (ValueError, KeyError, struct.error) as exc:
        raise Failure(f"invalid VolGarden event: {exc}") from exc
    event = dict(zip(("market at season_id " + fields).split(), values))
    for key in ("market", "owner"):
        if key in event:
            event[key] = base58(event[key])
    return dict(name=name, **event)


INVOKE = re.compile(r"Program (\w+) invoke \[(\d+)\]")
END = re.compile(r"Program (\w+) (success|failed: .*)")


def read_logs(lines, instructions=None):
    """Match the active frame, including a VolGarden callback inside the VRF program."""
    stack, events = [], []
    cursor = 0
    for line in lines:
        if match := INVOKE.fullmatch(line):
            program, depth = match.groups()
            equal("invocation depth", int(depth), len(stack) + 1)
            ix = None
            if program == PROGRAM and instructions is not None:
                if cursor >= len(instructions):
                    raise Incomplete("missing VolGarden instruction metadata")
                ix = instructions[cursor]
                cursor += 1
            stack.append((program, ix, []))
        elif match := END.fullmatch(line):
            require(stack, "unmatched return")
            program, ix, local = stack.pop()
            equal("program return", match[1], program)
            if match[2] == "success":
                if ix is not None:
                    check_instruction(*ix, local)
                events.extend(local)
        elif line.startswith("Program data: ") and stack and stack[-1][0] == PROGRAM:
            stack[-1][2].append(decode(line[14:]))
        elif line.startswith("Log truncated"):
            raise Incomplete("truncated transaction logs")
    if stack:
        raise Incomplete("unterminated invocation")
    if instructions is not None:
        equal("logged VolGarden invocations", cursor, len(instructions))
    return events


# Check the signed trade inputs and callback bytes independently of their logs.
# Tick can be stale and an already settled callback can be a no-op.
INSTRUCTIONS = {discriminator("global:" + name): name for name in (
    "tick", "tick_fallback", "buy", "sell", "on_bell", "ring_bell",
    "void_season", "harvest", "exit")}


def check_instruction(data, accounts, events):
    kind = INSTRUCTIONS.get(data[:8])
    names = [e["name"] for e in events]
    allowed = {
        "tick": [[], ["Ticked"]],
        "tick_fallback": [[], ["Ticked"]],
        "buy": [["Traded"], ["Harvested", "Traded"], ["SeasonOpened", "Traded"],
                ["Harvested", "SeasonOpened", "Traded"]],
        "sell": [["Traded"]],
        "on_bell": [[], ["SeasonSettled"]],
        "ring_bell": [["BellRequested"], ["SeasonSettled"]],
        "void_season": [["SeasonSettled"]],
        "harvest": [["Harvested"]],
        "exit": [[], ["Harvested"]],
    }
    require(names in allowed.get(kind, [[]]), f"{kind}: missing or unexpected events {names}")
    if not events:
        return
    market_index = int(kind in ("buy", "sell", "tick_fallback", "ring_bell", "on_bell", "exit"))
    for event in events:
        equal(f"{kind}.market", event["market"], accounts[market_index])
    e = events[-1]
    if kind in ("buy", "sell"):
        side, amount, minimum = struct.unpack("<BQQ", data[8:])
        buy = kind == "buy"
        equal("Traded.buy", e["buy"], int(buy))
        equal("Traded.side", e["side"], side)
        equal("Traded.owner", e["owner"], accounts[0])
        equal("Traded.input", e["amount" if buy else "shares"], amount)
        require(e["shares" if buy else "amount"] >= minimum, "Traded.min_out")
        for prior in events[:-1]:
            equal(prior["name"] + ".at", prior["at"], e["at"])
            if prior["name"] == "Harvested":
                equal("Harvested.owner", prior["owner"], e["owner"])
            else:
                equal("SeasonOpened.season_id", prior["season_id"], e["season_id"])
    elif kind == "on_bell":
        random, season = struct.unpack("<32sQ", data[8:])
        equal("OnBell.season_id", e["season_id"], season)
        equal("OnBell.randomness", e["randomness"], bytes(32) if e["void"] else random)
    elif kind in ("ring_bell", "void_season") and e["name"] == "SeasonSettled":
        equal(f"{kind}.void", e["void"], 1)


def transaction_events(row, tx, address):
    sig = row["signature"]
    if not tx or not tx.get("meta") or tx["meta"].get("logMessages") is None:
        raise Incomplete(f"missing transaction {sig} or logs")
    meta = tx["meta"]
    equal("transaction slot", tx["slot"], row["slot"])
    equal("transaction signature", tx["transaction"]["signatures"][0], sig)
    equal("transaction status", meta["err"], row["err"])
    if meta["err"] is not None:
        return []
    msg = tx["transaction"]["message"]
    loaded = meta.get("loadedAddresses") or {}
    keys = msg["accountKeys"] + loaded.get("writable", []) + loaded.get("readonly", [])
    require(address in keys, f"missing market in {sig}")
    inner = {item["index"]: item["instructions"] for item in meta["innerInstructions"] or []}
    instructions = []
    for i, outer in enumerate(msg["instructions"]):
        for ix in [outer, *inner.get(i, [])]:
            if keys[ix["programIdIndex"]] == PROGRAM:
                instructions.append((unbase58(ix["data"]), [keys[j] for j in ix["accounts"]]))
    try:
        events = read_logs(meta["logMessages"], instructions)
    except Failure as exc:
        raise Failure(f"{sig}: {exc}") from exc
    return [dict(e, slot=tx["slot"], signature=sig,
                 network_fee=meta["fee"] if e.get("owner") == keys[0] else 0)
            for e in events if e["market"] == address]


def fresh(at, price, published):
    require(price > 0, f"nonpositive price {price}")
    require(-2 <= at - published <= 5, f"invalid price age {at - published}")


def u64(n):
    require(0 <= n < 2**64, f"outside u64: {n}")
    return n


class Meter:
    def __init__(self, opening):
        self.previous = opening["previous_price"]
        fresh(opening["at"], self.previous, opening["published_at"])
        self.sum_sq = 0
        self.covered = 0
        self.ticks = []
        self.checkpoints = []
        self.last = (self.previous, 0)

    def fill(self, end):
        while len(self.checkpoints) < end:
            self.checkpoints.append(self.last)

    def tick(self, e, second):
        equal("sample", e["sample"], len(self.ticks) + 1)
        equal("second", e["second"], second)
        require(0 <= second < 120, "outside measurement period")
        price = e["price"]
        fresh(e["at"], price, e["publish_time"])
        # Divide the magnitude to truncate towards zero on negative moves too.
        change = abs(price - self.previous) * 1_000_000_000 // self.previous
        self.sum_sq = u64(self.sum_sq + min(change, 20_000_000)**2)
        equal("sum_sq", e["sum_sq"], self.sum_sq)
        if len(self.checkpoints) <= second:
            self.fill(second + 1)
            self.covered += 1
        self.previous = price
        self.last = self.checkpoints[second] = (price, self.sum_sq)
        self.ticks.append([e["slot"], second, price, e["publish_time"]])


def ceil_div(n, d):
    return (n + d - 1) // d


class Pool:
    def __init__(self, seed, fee_ppm):
        require(seed >= 100 * PPM, "seed below minimum")
        require(0 <= fee_ppm < PPM, "invalid fee_ppm")
        self.reserves = [seed, seed]
        self.collateral = seed
        self.positions = {}
        self.fee_ppm = fee_ppm
        self.fees = 0
        self.paid = 0

    def trade(self, e):
        side, owner = e["side"], e["owner"]
        require(side in (0, 1) and e["buy"] in (0, 1), "invalid side or direction")
        position = self.positions.setdefault(owner, [0, 0])
        x, y = self.reserves[side], self.reserves[1 - side]
        product = x * y
        if e["buy"]:
            gross = e["amount"]
            fee = ceil_div(gross * self.fee_ppm, PPM)
            net = gross - fee
            new_y = u64(y + net)
            new_x = ceil_div(product, new_y)
            shares = u64(x + net - new_x)
            equal("shares", e["shares"], shares)
            position[side] = u64(position[side] + shares)
            self.collateral = u64(self.collateral + net)
        else:
            shares = e["shares"]
            require(0 < shares <= position[side], "sale exceeds position")
            offered = u64(x + shares)
            discriminant = (offered - y)**2 + 4 * product
            root = math.isqrt(discriminant)
            root += int(root * root < discriminant)
            gross = (offered + y - root) // 2
            fee = ceil_div(gross * self.fee_ppm, PPM)
            equal("amount", e["amount"], gross - fee)
            new_x, new_y = offered - gross, y - gross
            self.collateral = u64(self.collateral - gross)
            position[side] -= shares
        require(gross >= 10_000 and shares > 0, "trade below minimum")
        equal("fee", e["fee"], fee)
        self.fees = u64(self.fees + fee)
        self.reserves[side], self.reserves[1 - side] = new_x, new_y
        require(new_x * new_y >= product, "decreasing reserve product")
        equal("storm_reserve", e["storm_reserve"], self.reserves[0])
        equal("calm_reserve", e["calm_reserve"], self.reserves[1])
        if not any(position):
            del self.positions[owner]

    def settle(self, storm):
        for i in (0, 1):
            equal("backing", self.reserves[i] + sum(p[i] for p in self.positions.values()),
                  self.collateral)
        self.storm = storm
        pool = self.payout(*self.reserves)
        self.escrow = u64(self.collateral - pool)
        return dict(pool=pool, escrow=self.escrow, open_positions=len(self.positions))

    def payout(self, storm, calm):
        return (storm * self.storm + calm * (PPM - self.storm)) // PPM

    def harvest(self, e):
        require(e["owner"] in self.positions, f"no position for {e['owner']}")
        storm, calm = self.positions.pop(e["owner"])
        equal("storm", e["storm"], storm)
        equal("calm", e["calm"], calm)
        amount = self.payout(storm, calm)
        equal("payout", e["payout"], amount)
        self.paid = u64(self.paid + amount)
        self.escrow = u64(self.escrow - amount)
        return amount


def draw(e, elapsed, meter, requests, k, pool):
    require(elapsed >= 120, "early settlement")
    meter.fill(120)
    equal("samples", e["samples"], len(meter.ticks))
    equal("covered_seconds", e["covered_seconds"], meter.covered)
    reason = 2 if elapsed >= 720 else 1 if meter.covered < 100 else 0
    equal("void_reason", e["void_reason"], reason)
    if reason:
        equal("randomness", e["randomness"], bytes(32))
        bell, v, storm = 0, 0, PPM // 2
    else:
        require(requests, "missing BellRequested")
        bell = 90 + int.from_bytes(e["randomness"][:8], "little") % 30
        v = meter.checkpoints[bell][1] // (bell + 1)
        storm = v**2 * PPM // (v**2 + k**2)
    result = dict(bell=bell, v=v, k=k, storm_ppm=storm, void=int(bool(reason)),
                  void_reason=reason, **pool.settle(storm))
    for field, value in result.items():
        equal(field, e[field], value)
    return dict(result, calm_ppm=PPM - storm, covered_seconds=meter.covered,
                sum_sq=meter.sum_sq, samples=len(meter.ticks), collateral=pool.collateral)


def report(season, events, addresses, rpc):
    explorer = "https://explorer.solana.com"
    cluster = "?cluster=custom&customUrl=" + urllib.parse.quote(rpc, safe="")
    links = {key: f"{explorer}/address/{value}" + (
        "?cluster=devnet" if key in ("program", "admin", "mint") else cluster)
        for key, value in addresses.items()}
    transactions = {"SeasonOpened": "opening", "SeasonSettled": "settlement"}
    for event in events:
        key = transactions.get(event["name"])
        if key:
            links[key] = f"{explorer}/tx/{event['signature']}{cluster}"
    command = ["python3", "-I", "scripts/verify.py", "--season", str(season)]
    if addresses["market"] != DEFAULT_MARKET:
        command.extend(["--market", addresses["market"]])
    if rpc != DEFAULT_RPC:
        command.extend(["--rpc", rpc])
    return dict(season=season, rpc=rpc, addresses=addresses, ring="unchecked",
                command=shlex.join(command + ["--save"]), trust=TRUST.copy(), links=links)


def compare_account(market, season, opening, meter, requests, result, pool, proof):
    row = market.results[season % 32]
    stored = row["season_id"]
    if season < stored <= market.latest and (stored - season) % 32 == 0:
        proof["ring"] = "overwritten"
    else:
        proof["ring"] = "mismatch"
        equal("Market.season_id", stored, season)
        for key in ("k", "bell", "v", "storm_ppm", "void", "void_reason"):
            equal("Market." + key, row[key], result[key])
        equal("Market.open_positions (missing harvest?)", row["open_positions"], len(pool.positions))
        equal("Market.escrow", row["escrow"], pool.escrow if pool.positions else 0)
        if pool.positions:
            raise Incomplete(f"{len(pool.positions)} harvest(s) still pending on chain")
        proof["ring"] = "matched"
    require(not pool.positions, "missing harvest after ring overwrite")
    if market.idle and season == market.latest:
        equal("Market.opened_at", market.opened, opening["at"])
        equal("Market.season_samples", market.samples, len(meter.ticks))
        equal("Market.bell_attempt", market.attempts, len(requests))
        equal("Market.sum_sq", market.sum_sq, meter.sum_sq)
        equal("Market.covered_seconds", market.covered, meter.covered)
        for i, checkpoint in enumerate(meter.checkpoints):
            equal(f"Market.checkpoints[{i}]", market.checkpoints[i], checkpoint)


def replay(season, events, market, rpc, proof=None):
    if proof is None:
        proof = report(season, events, market.addresses, rpc)
    if not events:
        raise Incomplete("no retained transactions")
    opening = events[0]
    equal("first event", opening["name"], "SeasonOpened")
    start = opening["at"]
    equal("opened_at", opening["opened_at"], start)
    if "last_tick_at" in opening:
        require(start - opening["last_tick_at"] in (0, 1), "invalid opening tick time")
        fresh(opening["last_tick_at"], opening["previous_price"], opening["published_at"])
    else:
        proof["trust"].append("Legacy opening without a recorded observation time")
    require(opening["measured_seconds"] >= 300, "opening during warmup")
    require(1 <= opening["rate_window"] <= 1800, "invalid rate_window")
    require(opening["strike_mul_ppm"] > 0, "invalid strike_mul_ppm")
    k = opening["rate"] * opening["strike_mul_ppm"] // PPM
    k = max(PPM, min(4_000_000_000_000_000, k))
    equal("SeasonOpened.k", opening["k"], k)
    pool = Pool(opening["seed"], opening["fee_ppm"])
    meter = Meter(opening)
    requests, trades, harvests = [], [], []
    fees = {}
    settlement = None
    # RPC blockTime can differ from the Clock sysvar sampled by the instruction.
    # The program's event time is clamped to last_at, even across a clock rollback.
    last_at, last_slot = start, opening["slot"]
    for i, e in enumerate(events):
        name, at, slot = e["name"], e["at"], e["slot"]
        try:
            equal("season_id", e["season_id"], season)
            equal("market", e["market"], market.addresses["market"])
            require(at >= last_at and slot >= last_slot, "time or slot regressed")
            last_at, last_slot = at, slot
            elapsed = at - start
            if i == 0:
                continue
            if i == 1:
                require(name == "Traded" and e["buy"] and elapsed == 0
                        and e["signature"] == opening["signature"], "missing opening buy")
            equal("harvest after settlement", name == "Harvested", settlement is not None)
            if name == "Ticked":
                meter.tick(e, elapsed)
            elif name == "Traded":
                require(elapsed < 90, "trade after lock")
                pool.trade(e)
                fees[e["signature"]] = e["network_fee"]
                trades.append(e)
            elif name == "BellRequested":
                require(120 <= elapsed < 720 and meter.covered >= 100, "invalid request")
                if requests:
                    require(at - requests[-1]["at"] >= 15, "early retry")
                equal("attempt", e["attempt"], len(requests) + 1)
                requests.append(e)
            elif name == "SeasonSettled":
                result = draw(e, elapsed, meter, requests, k, pool)
                settlement = e
            elif name == "Harvested":
                pool.harvest(e)
                harvests.append(e)
            else:
                raise Failure("unexpected event")
        except Failure as exc:
            raise Failure(f"{name} at slot {slot}: {exc}") from exc
    require(settlement is not None, "missing SeasonSettled")
    compare_account(market, season, opening, meter, requests, result, pool, proof)
    require(pool.escrow <= len(harvests), "excess dust")
    equal("collateral distribution", result["pool"] + pool.paid + pool.escrow, pool.collateral)
    result.update(paid=pool.paid, dust=pool.escrow)
    gaps = [b[0] - a[0] for a, b in zip(meter.ticks, meter.ticks[1:])]
    latency = None if result["void"] else settlement["slot"] - requests[0]["slot"]
    # Individual timestamps are whole seconds. Preserve exact gaps in slots
    # and estimate milliseconds from this season's observed mean slot duration.
    span = settlement["slot"] - opening["slot"]
    ms = (settlement["at"] - start) * 1000 / span if span else None
    median = statistics.median(gaps) if gaps else None
    worst = max(gaps, default=None)
    metrics = dict(crank_reads=len(meter.ticks), median_tick_slots=median,
                   worst_tick_slots=worst, vrf_slots=latency, estimated_ms_per_slot=ms,
                   estimated_median_tick_ms=round(ms * median) if ms and gaps else None,
                   estimated_worst_tick_ms=round(ms * worst) if ms and gaps else None,
                   trade_fee_units=str(pool.fees), player_network_lamports=str(sum(fees.values())))
    inputs = dict(opening=opening, tick_columns=["slot", "second", "price", "publish_time"],
                  ticks=meter.ticks, trades=trades, requests=requests,
                  settlement=dict(settlement, randomness=settlement["randomness"].hex()),
                  harvests=harvests)
    proof.update(status="verified", metrics=metrics, result=result, inputs=inputs)
    return proof


def collect(rpc, address, seasons):
    """Walk backwards to the first requested opening, then replay forwards.

    A newer season cannot contain earlier ticks or trades. Probe the older
    edge of each newer range and keep its signatures for delayed harvests.
    """
    oldest, newest = seasons[0], seasons[-1]
    history = {s: [] for s in seasons}
    deferred = []
    started = False

    def read(rows):
        return [e for row, tx in zip(rows, rpc.transactions(rows))
                for e in transaction_events(row, tx, address)]

    done = False
    for page in pages(rpc, address):
        if not started and page:
            # At most one probe for a whole page of later seasons. Narrow the
            # boundary on the last page to avoid downloading a whole live season.
            for end in (len(page), 750, 500, 250):
                if end > len(page):
                    continue
                probe = read([page[end - 1]])
                if any(e["season_id"] > newest and e["name"] != "Harvested" for e in probe):
                    deferred.extend(page[:end - 1])
                    page = page[end - 1:]
                    break
        for offset in range(0, len(page), BATCH):
            rows = page[offset:offset + BATCH]
            # Reverse transaction order only, preserving event order within each
            # transaction (e.g. harvest, opening, trade in one buy).
            for e in read(rows[::-1])[::-1]:
                season = e["season_id"]
                if season in history:
                    history[season].append(e)
                    started = True
                if e["name"] != "Harvested" and (season < oldest or (
                        season == oldest and e["name"] == "SeasonOpened")):
                    done = True
                    break
            if done:
                break
        if done:
            break

    for events in history.values():
        events.reverse()
    # Opening a later season can itself harvest a position in this one.
    needed = sum(e["open_positions"] if e["name"] == "SeasonSettled"
                 else -int(e["name"] == "Harvested")
                 for events in history.values() for e in events)
    deferred.reverse()
    for offset in range(0, len(deferred), BATCH):
        if needed <= 0:
            break
        for e in read(deferred[offset:offset + BATCH]):
            if e["season_id"] in history:
                history[e["season_id"]].append(e)
                if e["name"] == "Harvested":
                    needed -= 1
    if not done:
        # A pruned prefix must not discard the later, complete seasons.
        for season, events in history.items():
            if events:
                if events[0]["name"] != "SeasonOpened":
                    history[season] = []
                break
    return history


def save(proof):
    folder = Path("evidence")
    address = proof["addresses"]["market"]
    if address != DEFAULT_MARKET:
        if len(unbase58(address)) != 32:
            raise ValueError("invalid market address")
        folder /= address
    dest = folder / f"season-{proof['season']}.json"
    folder.mkdir(parents=True, exist_ok=True)
    proof["checked_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with tempfile.NamedTemporaryFile("w", dir=dest.parent, suffix=".tmp",
                                     encoding="utf-8", delete=False) as out:
        json.dump(proof, out, ensure_ascii=False, separators=(",", ":"))
        out.write("\n")
    os.chmod(out.name, 0o644)
    os.replace(out.name, dest)
    return dest


def snapshot(rpc, address, seasons, market):
    # A slow download can span several harvests. If the result changed, page
    # again from the new tip so a moving account cannot imply a missing log.
    for _ in range(3):
        history = collect(rpc, address, seasons)
        pending = [s for s in seasons if market.results[s % 32]["open_positions"]]
        if not pending:
            return market, history
        updated = Market.load(rpc, address)
        if all(market.results[s % 32] == updated.results[s % 32] for s in pending):
            return market, history
        market = updated
    raise Incomplete("harvests still changing the result ring")


def mismatch(proof, error, persist):
    proof.update(status="mismatch", mismatches=[str(error)])
    saved = f" → {save(proof)}" if persist else ""
    print(f"Season {proof['season']} FAIL: {error}{saved}")
    return 1


def verify(args):
    rpc = Rpc(args.rpc)
    seasons = [args.season] if args.season else []
    addresses = dict(program=PROGRAM, market=args.market)
    try:
        market = Market.load(rpc, args.market)
        addresses = market.addresses
        latest = market.latest
        if args.season:
            if args.season > latest:
                raise Incomplete(f"season {args.season} has not settled")
        else:
            if latest < 1:
                raise Incomplete("no settled seasons")
            seasons = list(range(max(1, latest - args.last + 1), latest + 1))
        print(f"Reading seasons {seasons[0]}–{seasons[-1]} from {args.rpc}", flush=True)
        market, history = snapshot(rpc, args.market, seasons, market)
    except Failure as exc:
        # A failed shared scan cannot identify which season contradicted the logs.
        if len(seasons) != 1:
            raise
        return mismatch(report(seasons[0], [], addresses, args.rpc), exc, args.save)
    status = 0
    for season in seasons:
        proof = report(season, history[season], market.addresses, args.rpc)
        try:
            replay(season, history[season], market, args.rpc, proof)
            r, m = proof["result"], proof["metrics"]
            for note in proof["trust"][len(TRUST):]:
                print(f"Season {season}: {note}")
            draw_text = f"VOID {r['void_reason']}" if r["void"] else f"bell {r['bell']}"
            saved = f" → {save(proof)}" if args.save else ""
            timing = ""
            if m["median_tick_slots"] is not None:
                timing = f" · tick median/worst {m['median_tick_slots']:g}/{m['worst_tick_slots']} slots"
            if m["vrf_slots"] is not None:
                timing += f" · VRF {m['vrf_slots']} slots"
            print(f"Season {season} VERIFIED · {m['crank_reads']} reads{timing} · {draw_text} · "
                  f"Storm {r['storm_ppm']} ppm · dust {r['dust']} · ring {proof['ring']}{saved}")
        except Failure as exc:
            status = mismatch(proof, exc, args.save)
        except Incomplete as exc:
            print(f"Season {season} INCOMPLETE HISTORY: {exc}")
            status = status or 2
    print(f"{rpc.fetched} transactions downloaded")
    return status


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--season", type=int, help="settled season number")
    group.add_argument("--last", type=int, help="up to this many latest settled seasons")
    parser.add_argument("--market", default=DEFAULT_MARKET)
    parser.add_argument("--rpc", default=DEFAULT_RPC)
    parser.add_argument("--save", action="store_true", help="write finished checks to evidence/")
    args = parser.parse_args()
    if (args.season if args.season is not None else args.last) < 1:
        parser.error("season and count must be positive")
    if urllib.parse.urlsplit(args.rpc).scheme not in ("http", "https"):
        parser.error("expected an HTTP(S) RPC endpoint")
    start = time.monotonic()
    print("Trust: " + " · ".join(TRUST))
    try:
        return verify(args)
    except Failure as exc:
        print(f"FAIL: {exc}")
        return 1
    except (Incomplete, OSError, sqlite3.Error, zlib.error, KeyError, IndexError, TypeError,
            ValueError, struct.error) as exc:
        print(f"INCOMPLETE HISTORY: {exc}")
        return 2
    finally:
        print(f"Elapsed {time.monotonic() - start:.1f}s")


if __name__ == "__main__":
    sys.exit(main())
