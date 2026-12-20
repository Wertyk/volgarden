#!/usr/bin/env python3
"""Independent VolGarden replay. Run from the repository root with Python 3.11+.

    python3 -I scripts/verify.py --season 5 --save
    python3 -I scripts/verify.py --last 20

Only read-only JSON-RPC calls. A cold run needs about 25 seconds per 1,200
transactions at the rate limit, plus index lookups and network delays.
Exit codes: 0 verified, 1 mismatch, 2 incomplete history or usage error.
"""
import argparse
import base64
from contextlib import closing
import hashlib
import http.client
import itertools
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
import threading
import time
import urllib.parse
import urllib.request
import zlib

PROGRAM = "F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa"
# The program's ["identity"] PDA is passed to ring_bell, but never to the crank.
BELL_IDENTITY = "GxYi77nbcxe1jgiiy89jcQjS2VPs6RCqYLJGdoQYWc5Z"
# OnBell's scoped vrf_program_identity from the program IDL.
CALLBACK_IDENTITY = "Gc5EMYPcPXhd2dP2zHY5w9yqAUqjtkj5DP66NxwbCVwE"
DEFAULT_MARKET = "CQ6Hen1nt3LhdYQCcWL9nrSuv3Vxx44P7Hiwa8WHzyrt"
DEFAULT_RPC = "https://devnet-eu.magicblock.app"
TRUST = ["Rollup transaction history and account state",
         "Replays recorded oracle prices and publication times without fetching them from the oracle",
         "The program’s VRF signature check",
         "Opening event’s background rate, pool deposit, fee, memory (rate window) and strike factor"]
PPM = 1_000_000
BATCH = 25
SLOTS_PER_SECOND = 100
TICK_SLOTS = 10
DEADLINE = 720
MARGIN = 15
BLOCK_OPTIONS = {"transactionDetails": "signatures", "maxSupportedTransactionVersion": 1}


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
                with urllib.request.urlopen(request, timeout=3 if method == "getBlock" else 20) as response:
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
                # Optional block probes retry on nearby slots instead.
                if method == "getBlock" or attempt == 4:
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


def pages(rpc, address, before=None):
    options = {"limit": 1000}
    seen = set()
    last_slot = math.inf
    if before:
        options["before"] = before
        seen.add(before)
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


def read_logs(lines, instructions=None, writable=None):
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
                    check_instruction(*ix, local, writable=writable)
                events.extend(local)
            elif not stack and instructions is not None:
                raise Failure("failed invocation in successful transaction")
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
    "void_season", "harvest", "exit", "set_config")}


def check_instruction(data, accounts, events, writable=None):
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
    if kind is None:
        return
    market_index = int(kind not in ("tick", "harvest", "void_season"))
    require(len(accounts) > market_index, f"{kind}: missing market")
    market = accounts[market_index]
    require(writable is None or market in writable, f"{kind}: read-only market")
    for event in events:
        equal(f"{kind}.market", event["market"], market)
    if kind == "set_config":
        events.append(dict(name="SetConfig", market=market, season_id=None))
        return
    if kind in ("buy", "sell", "exit", "harvest"):
        index = 1 if kind == "harvest" else 2
        require(len(accounts) > index, f"{kind}: missing player")
        player = accounts[index]
        require(player not in (market, PROGRAM), f"{kind}: invalid player")
        require(writable is None or player in writable, f"{kind}: read-only player")
        if kind == "exit" and not events:
            events.append(dict(name="Exit", market=market, season_id=None, owner=accounts[0]))
        for event in events:
            if "owner" in event:
                if kind != "harvest":
                    equal(event["name"] + ".owner", event["owner"], accounts[0])
                event["player"] = player
    if kind == "on_bell":
        require(len(data) == 48, "on_bell: invalid arguments")
        random, season = struct.unpack("<32sQ", data[8:])
        if not events:
            # A successful callback is itself evidence. Only replay knows
            # whether the market was still waiting for this response.
            events.append(dict(name="OnBell", market=market, season_id=season, randomness=random))
            return
        e = events[0]
        equal("OnBell.season_id", e["season_id"], season)
        equal("OnBell.randomness", e["randomness"], bytes(32) if e["void"] else random)
    if not events:
        return
    e = events[-1]
    if kind in ("buy", "sell"):
        require(len(data) == 25, f"{kind}: invalid arguments")
        side, amount, minimum = struct.unpack("<BQQ", data[8:])
        buy = kind == "buy"
        equal("Traded.buy", e["buy"], int(buy))
        equal("Traded.side", e["side"], side)
        equal("Traded.input", e["amount" if buy else "shares"], amount)
        require(e["shares" if buy else "amount"] >= minimum, "Traded.min_out")
        for prior in events[:-1]:
            equal(prior["name"] + ".at", prior["at"], e["at"])
            if prior["name"] == "Harvested":
                require(0 < prior["season_id"] < e["season_id"], "invalid inline harvest season")
            else:
                equal("SeasonOpened.season_id", prior["season_id"], e["season_id"])
    elif e["name"] == "SeasonSettled":
        # draw() independently derives the reason from time, coverage and requests.
        reasons = {"on_bell": (0, 2), "ring_bell": (1, 2), "void_season": (2,)}
        require(e["void_reason"] in reasons[kind], f"{kind}: invalid settlement cause")


def transaction_keys(tx):
    loaded = tx["meta"].get("loadedAddresses") or {}
    return (tx["transaction"]["message"]["accountKeys"] + loaded.get("writable", [])
            + loaded.get("readonly", []))


def writable_keys(msg, meta):
    header = msg.get("header")
    keys = msg["accountKeys"]
    loaded = meta.get("loadedAddresses") or {}
    if header is None:
        # Older recordings omit static privileges. Lookup-table entries
        # still distinguish writable and read-only addresses.
        return set(keys + loaded.get("writable", []))
    signed = header["numRequiredSignatures"]
    end = len(keys) - header["numReadonlyUnsignedAccounts"]
    signed_end = signed - header["numReadonlySignedAccounts"]
    require(0 < signed_end <= signed <= end <= len(keys), "invalid account header")
    return set(keys[:signed_end] + keys[signed:end] + loaded.get("writable", []))


def transaction_events(row, tx, address, indexed_by=None):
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
    keys = transaction_keys(tx)
    if indexed_by:
        require(indexed_by in keys, f"missing indexed account in {sig}")
        if address not in keys:
            return []
    require(address in keys, f"missing market in {sig}")
    inner = {}
    for item in meta["innerInstructions"] or []:
        index = item["index"]
        require(0 <= index < len(msg["instructions"]) and index not in inner, "invalid inner index")
        inner[index] = item["instructions"]
    instructions = []
    for i, outer in enumerate(msg["instructions"]):
        for ix in [outer, *inner.get(i, [])]:
            require(0 <= ix["programIdIndex"] < len(keys), "invalid program index")
            if keys[ix["programIdIndex"]] == PROGRAM:
                require(all(0 <= j < len(keys) for j in ix["accounts"]), "invalid account index")
                instructions.append((unbase58(ix["data"]), [keys[j] for j in ix["accounts"]]))
    try:
        events = read_logs(meta["logMessages"], instructions, writable_keys(msg, meta))
    except Failure as exc:
        raise Failure(f"{sig}: {exc}") from exc
    for e in events:
        if e["name"] == "OnBell":
            e["block_time"] = tx.get("blockTime") if tx.get("blockTime") is not None else row.get("blockTime")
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
        self.players = {}
        self.owners = {}
        self.fee_ppm = fee_ppm
        self.fees = 0
        self.paid = 0

    def bind(self, e):
        owner, player = e["owner"], e.get("player")
        require(player and player != owner, "missing or invalid player")
        equal("player account", player, self.players.setdefault(owner, player))
        equal("player owner", owner, self.owners.setdefault(player, owner))

    def trade(self, e):
        self.bind(e)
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
        self.bind(e)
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
    reason = 2 if elapsed >= DEADLINE else 1 if meter.covered < 100 else 0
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
    if events is None:
        raise Incomplete("season events found but no complete range from opening to settlement")
    if not events:
        raise Incomplete("no retained transactions")
    if proof is None:
        proof = report(season, events, market.addresses, rpc)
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
        name, slot = e["name"], e["slot"]
        try:
            equal("season_id", e["season_id"], season)
            equal("market", e["market"], market.addresses["market"])
            if name == "Exit":
                pool.bind(e)
                require(e["owner"] not in pool.positions, "exit: missing harvest")
                continue
            at = e["at"]
            require(at >= last_at and slot >= last_slot, "time or slot regressed")
            if slot == last_slot:
                equal("time in same slot", at, last_at)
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
                require(120 <= elapsed < DEADLINE and meter.covered >= 100, "invalid request")
                if requests:
                    require(at - requests[-1]["at"] >= 15, "early retry")
                equal("attempt", e["attempt"], len(requests) + 1)
                requests.append(e)
            elif name == "SeasonSettled":
                result = draw(e, elapsed, meter, requests, k, pool)
                settlement = e
            elif name == "Harvested":
                pool.harvest(e)
                harvests.append({key: value for key, value in e.items() if key != "player"})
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


def bell_slots(rpc, address, seasons):
    """Sparse secondary index for older seasons, including retries and other markets."""
    slots = {}
    if not seasons:
        return slots
    for page in pages(rpc, BELL_IDENTITY):
        for offset in range(0, len(page), BATCH):
            rows = page[offset:offset + BATCH]
            for row, tx in zip(rows, rpc.transactions(rows)):
                for e in transaction_events(row, tx, address, BELL_IDENTITY):
                    if e["name"] not in ("BellRequested", "SeasonSettled"):
                        continue
                    season = e["season_id"]
                    if season < seasons[0]:
                        return slots
                    # A deadline void can be arbitrarily far from opening.
                    # Prefer the first request or a coverage void as a hint.
                    if season in seasons and e.get("void_reason") != 2:
                        slots[season] = e["slot"]
            if len(slots) == len(seasons):
                return slots
    return slots


def nearby_block(rpc, slot):
    """A signature in any transaction in the block can anchor a 'before' query."""
    for delta in (0, TICK_SLOTS, -TICK_SLOTS, 1, -1):
        try:
            block = rpc.call("getBlock", [slot + delta, BLOCK_OPTIONS])
        except Incomplete:
            continue
        if block and block.get("signatures"):
            return block, slot + delta
    return {}, slot


def tick_hint(rpc, address, season, ceiling, phase):
    """An expired season may have no ring_bell at all. Sample one crank
    block every 90 seconds in batches, without paging the market index.
    """
    top = ceiling - (ceiling - phase) % TICK_SLOTS
    stride = 90 * SLOTS_PER_SECOND
    for high in range(top, 0, -stride * BATCH):
        slots = range(high, max(0, high - stride * BATCH), -stride)
        try:
            blocks = rpc.batch("getBlock", [[s, BLOCK_OPTIONS] for s in slots])
        except Incomplete:
            return None
        rows = [dict(signature=sig, slot=s, err=None) for s, block in zip(slots, blocks)
                if block for sig in block.get("signatures", [])]
        if not rows:
            return None
        for offset in range(0, len(rows), BATCH):
            batch = rows[offset:offset + BATCH]
            for row, tx in zip(batch, rpc.transactions(batch)):
                if tx["meta"]["err"] is not None or address not in transaction_keys(tx):
                    continue
                if tx["slot"] != row["slot"]:
                    raise Incomplete("block probe returned the wrong slot")
                for e in transaction_events(row, tx, address):
                    if e["name"] == "Ticked":
                        if e["season_id"] == season:
                            return e["slot"] + (DEADLINE + MARGIN - e["second"]) * SLOTS_PER_SECOND
                        if e["season_id"] < season:
                            return None
    return None


def probe_indices(page):
    """Locate activity without downloading whole pages of idle ticks."""
    # A season spans more than a page. During drawing even the live crank
    # emits nothing. Probe transactions outside its regular cadence separately
    # so a lone retry, timeout or callback between idle edges is still visible.
    phase = statistics.mode(row["slot"] % TICK_SLOTS for row in page)
    edges = {0, len(page) - 1}
    probes = set(edges)
    for i, row in enumerate(page):
        if row["slot"] % TICK_SLOTS != phase:
            probes.add(i)
        if i and row["slot"] == page[i - 1]["slot"]:
            probes.update((i - 1, i))
    # A phase change or an irregular crank is not evidence that the whole
    # page is active. Bound speculative reads to one batch.
    if len(probes) > BATCH:
        probes = edges.union(range(100, len(page), 100))
    return sorted(probes)


def indexed_rows(rpc, key, low, high=math.inf):
    """Oldest first within the range, even for a frequent trader."""
    candidates = []
    for page in pages(rpc, key):
        candidates.extend(row for row in page if low <= row["slot"] <= high)
        if page and page[-1]["slot"] < low:
            break
    return candidates[::-1]


def latest_hint(rpc, head, opened):
    anchor, slot = head, head["slot"]
    if anchor.get("blockTime") is None:
        anchor, slot = nearby_block(rpc, slot)
    if anchor.get("blockTime") is not None:
        seconds = opened + DEADLINE + MARGIN - anchor["blockTime"]
        return slot + seconds * SLOTS_PER_SECOND
    return None


def complete_history(rpc, address, season, opening, rows, decoded, tip, contiguous):
    """Fill in requests, callbacks and harvests by signature. An index hit
    contributes the entire transaction, including any earlier silent calls.
    """
    def matching(name):
        return [e for events in decoded.values() for e in events
                if e["name"] == name and e["season_id"] == season]

    def read(candidates, key=None, stop=None):
        missing = [row for row in candidates if row["signature"] not in decoded]
        for offset in range(0, len(missing), BATCH):
            batch = missing[offset:offset + BATCH]
            done = False
            for row, tx in zip(batch, rpc.transactions(batch)):
                events = transaction_events(row, tx, address, key)
                decoded[row["signature"]] = events
                if stop and any(e["season_id"] == season and e["name"] == stop for e in events):
                    done = True
            if done:
                break

    low = opening["slot"]
    high = tip[0]["slot"] if tip else rows[0]["slot"]
    if not contiguous:
        # No tick can contribute to the draw after second 119. Both
        # identity indexes include calls even on the regular tick cadence.
        for key in (BELL_IDENTITY, CALLBACK_IDENTITY):
            read(indexed_rows(rpc, key, low, high), key)

    # A harvest can be arbitrarily late or inline in the next buy. Look up
    # every outstanding player before choosing the earliest upper bound.
    settled = matching("SeasonSettled")
    harvested = {e["owner"] for e in matching("Harvested")}
    if not settled or len(harvested) < settled[0]["open_positions"]:
        players = {e["owner"]: e["player"] for e in matching("Traded")}
        start = settled[0]["slot"] if settled else low
        for owner, player in players.items():
            if owner not in harvested:
                read(indexed_rows(rpc, player, start, high), player, "Harvested")
    if matching("SeasonSettled"):
        return

    # void_season needs only the market. Start just before the earliest
    # harvest, or at the tip if no player has claimed yet. Never page back
    # through the hours of idle ticks *after* a known harvest.
    harvest = min(matching("Harvested"), key=lambda e: e["slot"], default=None)
    if harvest and harvest["slot"] <= rows[0]["slot"]:
        cursor = next((i for i, row in enumerate(rows) if row["signature"] == harvest["signature"]), None)
        if cursor is not None:
            read(rows[cursor:cursor + BATCH], stop="SeasonSettled")
        if matching("SeasonSettled") or harvest["at"] < opening["at"] + DEADLINE:
            return
    elif tip and high > rows[0]["slot"]:
        if harvest:
            stream = pages(rpc, address, harvest["signature"])
        else:
            stream = itertools.chain([tip], pages(rpc, address, tip[-1]["signature"]))
        for page in stream:
            if not page:
                continue
            # The timeout itself may occupy a regular crank slot.
            read(page[:BATCH], stop="SeasonSettled")
            if not matching("SeasonSettled"):
                read([page[i] for i in probe_indices(page)])
            if matching("SeasonSettled"):
                return
            if page[-1]["slot"] <= rows[0]["slot"]:
                break

    # Irregular pages can hide a timeout from the initial probes.
    deadline = low + DEADLINE * SLOTS_PER_SECOND
    window = [row for row in rows if abs(row["slot"] - deadline) <= MARGIN * SLOTS_PER_SECOND]
    read(sorted(window, key=lambda row: abs(row["slot"] - deadline)), stop="SeasonSettled")


def ordered_history(rpc, decoded, rows):
    """Keep invocation order within each transaction. For ties across
    indexes use market order, or the block when outside that cursor.
    """
    by_slot = {}
    for sig, events in decoded.items():
        if events:
            by_slot.setdefault(events[0]["slot"], []).append(sig)
    for slot in sorted(by_slot):
        signatures = by_slot[slot]
        if len(signatures) > 1:
            order = [row["signature"] for row in reversed(rows) if row["slot"] == slot]
            if not set(signatures).issubset(order):
                block = rpc.call("getBlock", [slot, BLOCK_OPTIONS])
                order = (block or {}).get("signatures", [])
                if not set(signatures).issubset(order):
                    raise Incomplete(f"cannot order transactions at slot {slot}")
            signatures.sort(key=order.index)
        for sig in signatures:
            yield from decoded[sig]


def season_events(rpc, history, season):
    """Replay invocation order before selecting this season's events.
    In particular a missing event can itself contradict a successful call.
    """
    events = []
    silent = []
    phase = "idle"
    for e in history:
        name, number = e["name"], e["season_id"]
        if name == "OnBell":
            if number != season or phase == "idle":
                continue  # WrongSeason or NotDrawing
            require(phase != "drawing" and last_at < expires,
                    f"on_bell at slot {e['slot']}: missing first settlement")
            silent.append(e)
            continue
        if name == "SetConfig":
            require(phase == "idle", "set_config during active season")
            continue
        if name == "Exit":
            if events:
                events.append(dict(e, season_id=season))
            continue
        if phase != "idle":
            require(e["at"] >= last_at, "market time regressed")
            last_at = e["at"]
            # Live before expiry is also NotDrawing. If the next recorded
            # Clock has reached expiry, check silent calls in that gap.
            if last_at >= expires:
                for call in silent:
                    slot = call["slot"]
                    require(slot != e["slot"], f"on_bell at slot {slot}: missing deadline settlement")
                    at = call["block_time"]
                    if at is None:
                        block = rpc.call("getBlock", [slot, BLOCK_OPTIONS])
                        at = (block or {}).get("blockTime")
                    # Block time is an estimate, not the instruction Clock.
                    if at is None or at >= expires:
                        raise Incomplete(f"on_bell at slot {slot} may have expired without settling")
            silent.clear()
            if number != season:
                require(name == "Harvested" and number < season,
                        f"interleaved season {number} at slot {e['slot']}")
        if number != season:
            continue
        events.append(e)
        if name == "SeasonOpened":
            phase = "live"
            last_at = e["at"]
            expires = last_at + DEADLINE
        elif name == "BellRequested":
            require(phase != "idle", "BellRequested outside an active season")
            phase = "drawing"
        elif name == "SeasonSettled":
            phase = "idle"
    return events


def read_season(rpc, address, season, stream, landing, tip=None):
    """Read the live interval contiguously. A deadline cursor only locates
    the opening. It cannot put an upper bound on the time of settlement.
    """
    rows, found = [], {}

    def fetch(indices):
        missing = [i for i in indices if i not in found]
        if missing:
            batch = [rows[i] for i in missing]
            for i, tx in zip(missing, rpc.transactions(batch)):
                found[i] = transaction_events(rows[i], tx, address)

    def extend(indices, boundary):
        # Idle transactions say nothing about the boundary. Only another
        # season's activity can rule out the rest of the range. Harvests
        # can be arbitrarily late, even inside another season's opening buy.
        for offset in range(0, len(indices), BATCH):
            batch = indices[offset:offset + BATCH]
            fetch(batch)
            for i in batch:
                for e in found[i]:
                    if e["season_id"] == season and e["name"] == boundary:
                        return e
                    if e["name"] in ("Harvested", "OnBell", "Exit", "SetConfig"):
                        continue
                    if boundary == "SeasonOpened" and e["season_id"] < season:
                        return e
                    if boundary == "SeasonSettled" and e["season_id"] > season:
                        return e
        return None

    pivot = opening = None
    for page in stream:
        if not page:
            continue
        if landing is not None:
            if not 0 <= landing - page[0]["slot"] <= SLOTS_PER_SECOND:
                raise Incomplete(f"block cursor missed slot {landing}")
            landing = None
        start = len(rows)
        rows.extend(page)
        if pivot is None:
            probes = [start + i for i in probe_indices(page)]
            fetch(probes)
            pivot = next((i for i in probes if any(
                e["season_id"] == season and e["name"] in ("Traded", "SeasonOpened", "Ticked")
                for e in found[i])), None)
            if pivot is None:
                if any(e["season_id"] is not None and e["season_id"] < season
                       and e["name"] not in ("Harvested", "OnBell")
                       for i in probes for e in found[i]):
                    break
                continue
            start = pivot
            # A trade or fresh sample belongs to the first 120 seconds.
            # Don't consume an idle hour if the opening itself was pruned.
            earliest = rows[pivot]["slot"] - (120 + MARGIN) * SLOTS_PER_SECOND
        stop = next((i for i in range(start, len(rows)) if rows[i]["slot"] < earliest), len(rows))
        opening = extend(range(start, stop), "SeasonOpened")
        if opening or stop < len(rows):
            break

    if not opening or opening["season_id"] != season:
        seen = any(e["season_id"] == season for events in found.values() for e in events)
        return None if seen else []

    # Always read through the measurement period, including silent calls
    # between the last fresh sample and the first request.
    newer = range(pivot - 1, -1, -1)
    drawing = opening["slot"] + 120 * SLOTS_PER_SECOND
    split = next((j for j, i in enumerate(newer) if rows[i]["slot"] > drawing), len(newer))
    boundary = extend(newer[:split + BATCH], "SeasonSettled")
    if boundary and boundary["season_id"] != season:
        return None

    decoded = {rows[i]["signature"]: found[i] for i in sorted(found, reverse=True)}
    complete_history(rpc, address, season, opening, rows, decoded, tip, boundary is not None)
    events = season_events(rpc, ordered_history(rpc, decoded, rows), season)
    if not any(e["name"] == "SeasonSettled" for e in events):
        return None
    return events


def collect(rpc, address, seasons, market=None):
    """Locate each season independently. Never splice a jump into a replay."""
    history = {s: [] for s in seasons}
    walk = pages(rpc, address)
    tip = next((p for p in walk if p), None)
    if not tip:
        return history
    head = tip[0]
    phase = statistics.mode(row["slot"] % TICK_SLOTS for row in tip)
    latest = market.latest if market and market.idle else None
    older = [s for s in seasons if market and s != latest]
    bells = bell_slots(rpc, address, older)

    before, ceiling = None, head["slot"]
    for season in reversed(seasons):
        landing = slot = None
        if season == latest:
            slot = latest_hint(rpc, head, market.opened)
        elif season in bells:
            # The first possible bell is 120 seconds after opening.
            slot = bells[season] + (DEADLINE - 120 + MARGIN) * SLOTS_PER_SECOND
        elif market:
            slot = tick_hint(rpc, address, season, ceiling, phase)
        if slot and 0 < slot < ceiling - SLOTS_PER_SECOND:
            block, landed = nearby_block(rpc, slot + (phase - slot) % TICK_SLOTS)
            if block:
                if season == latest and block.get("blockTime") is not None:
                    expected = market.opened + DEADLINE + MARGIN
                    if abs(block["blockTime"] - expected) > MARGIN:
                        raise Incomplete("block time missed the settlement window")
                before, ceiling = block["signatures"][0], landed
                landing = landed
        stream = pages(rpc, address, before) if before else itertools.chain([tip], walk)
        history[season] = read_season(rpc, address, season, stream, landing, tip)
        if history[season]:
            opening = history[season][0]
            before, ceiling = opening["signature"], opening["slot"]
        elif season != latest and slot is not None:
            # A bell or tick supplied this hint even if the market index was clipped.
            history[season] = None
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
        history = collect(rpc, address, seasons, market)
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


def verify(args, rpc):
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
        proof = report(season, history[season] or [], market.addresses, args.rpc)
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


def progress(rpc, stopped):
    # Keep printing even during a slow response or retry backoff.
    while not stopped.wait(8):
        print(f"Reading history · {rpc.fetched} transactions downloaded", flush=True)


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
    stopped = threading.Event()
    print("Trust: " + " · ".join(TRUST))
    try:
        rpc = Rpc(args.rpc)
        with closing(rpc.db):
            threading.Thread(target=progress, args=(rpc, stopped), daemon=True).start()
            return verify(args, rpc)
    except Failure as exc:
        print(f"FAIL: {exc}")
        return 1
    except (Incomplete, OSError, sqlite3.Error, zlib.error, KeyError, IndexError, TypeError,
            ValueError, struct.error) as exc:
        print(f"INCOMPLETE HISTORY: {exc}")
        return 2
    finally:
        stopped.set()
        print(f"Elapsed {time.monotonic() - start:.1f}s")


if __name__ == "__main__":
    sys.exit(main())
