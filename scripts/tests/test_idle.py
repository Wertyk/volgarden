"""Cold-cache CLI checks on a 100 slot/s rollup. Idle ticks are generated lazily."""
import base64
from collections import Counter
from contextlib import redirect_stdout
import io
import json
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch

from test_verify import MARKET, recording, v

IDENTITY = "GxYi77nbcxe1jgiiy89jcQjS2VPs6RCqYLJGdoQYWc5Z"
CALLBACK = "Gc5EMYPcPXhd2dP2zHY5w9yqAUqjtkj5DP66NxwbCVwE"


def player(owner):
    return "player-" + owner


def encode(event):
    fmt, fields = v.LAYOUTS[event["name"]]
    values = [event[key] for key in fields.split()]
    if "owner" in event:
        values[0] = v.unbase58(event["owner"])
    data = struct.pack("<8s32sqQ" + fmt, v.discriminator("event:" + event["name"]),
                       bytes(32), event["at"], event["season_id"], *values)
    return "Program data: " + base64.b64encode(data).decode()


def transaction(slot, events):
    event = events[-1] if events else {}
    name = event.get("name", "Ticked")
    kind = {"Ticked": "tick", "Traded": "buy", "SeasonSettled": "on_bell",
            "BellRequested": "ring_bell", "Harvested": "harvest"}[name]
    owner = event.get("owner", "payer")
    args = b""
    accounts = [1]
    if name == "Traded":
        kind = "buy" if event["buy"] else "sell"
        amount = event["amount"] if event["buy"] else event["shares"]
        args = struct.pack("<BQQ", event["side"], amount, 1)
        accounts = [0, 1, 2]
    elif name == "Harvested":
        accounts = [1, 2]
    elif name == "BellRequested":
        accounts = [0, 1, 4]
    elif name == "SeasonSettled":
        if event["void"]:
            kind = "void_season" if event["void_reason"] == 2 else "ring_bell"
            if kind == "ring_bell":
                accounts = [0, 1, 4]
        else:
            accounts = [0, 1]
            args = struct.pack("<32sQ", event["randomness"], event["season_id"])
    keys = [owner if name == "Traded" else "payer", MARKET, player(owner), v.PROGRAM]
    if kind == "ring_bell":
        keys.append(IDENTITY)
    if kind == "on_bell":
        keys[0] = CALLBACK
    ix = dict(programIdIndex=3, accounts=accounts, data=v.base58(v.discriminator("global:" + kind) + args))
    message = dict(accountKeys=keys, instructions=[ix])
    logs = [f"Program {v.PROGRAM} invoke [1]", *map(encode, events), f"Program {v.PROGRAM} success"]
    return dict(slot=slot, transaction=dict(message=message, signatures=[str(slot)]),
                meta=dict(err=None, logMessages=logs, innerInstructions=[], fee=0))


class Rollup:
    def __init__(self, starts=(4000,), idle=36000, reason=0, delay=0):
        self.events = {}
        self.account = bytearray(3816)
        self.account[:8] = v.discriminator("account:Market")
        for season, start in enumerate(starts, 1):
            self.add_season(season, start, reason, delay)
        self.tip = (starts[-1] + (720 if reason == 2 else 120) + idle) * 100
        self.extra = sorted(slot for slot in self.events if slot % 10)
        self.blocks = []
        self.empty = 0
        self.refuse = False
        self.offset = 0
        self.skew = 0
        self.missing_time = False
        self.downloads = []
        self.edits = {}
        self.indexes = Counter()
        self.requests = 0
        self.seconds = 0

    def add_season(self, season, start, reason, delay):
        template = recording(reason)
        for event in template:
            event["season_id"] = season
            for key in ("at", "opened_at", "published_at", "last_tick_at", "publish_time"):
                if key in event:
                    event[key] += start - 1000
        self.events[start * 100 + 1] = template[:2]
        self.events[start * 100 + 2] = template[2:3]
        self.events[start * 100 + 3] = template[3:4]
        count = 990 if reason == 1 else 1200
        for i in range(count):
            at = start + i // 10
            tick = dict(template[4 if i < 10 else 5], at=at, publish_time=at, second=i // 10, sample=i + 1)
            self.events[start * 100 + 10 * (i + 1)] = [tick]
        if reason != 1:
            self.events[(start + 120) * 100 + 1] = template[-4:-3]
        settled = template[-3]
        settled.update(samples=count, covered_seconds=count // 10)
        end = settled["at"] * 100 + 2
        self.events[end] = [settled]
        self.events[end + 100] = template[-2:-1]
        template[-1]["at"] += delay
        self.events[end + 101 + delay * 100] = template[-1:]
        data = self.account
        struct.pack_into("<Qq", data, 184, season, start)
        struct.pack_into("<QQ", data, 120, count, int(reason != 1))
        struct.pack_into("<Q", data, 256, tick["sum_sq"])
        data[357] = count // 10
        for i in range(120):
            last = template[4 if i == 0 else 5]
            struct.pack_into("<qQ", data, 360 + 16 * i, last["price"], last["sum_sq"])
        struct.pack_into("<5QIBBBx", data, 2280 + 48 * (season % 32), season, 0,
                         settled["storm_ppm"], settled["v"], settled["k"], 0,
                         settled["bell"], settled["void"], reason)

    def transaction(self, slot):
        tx = transaction(slot, self.events.get(slot, []))
        if slot in self.edits:
            self.edits[slot](tx["transaction"]["message"])
        return tx

    def signatures(self, address, options):
        self.indexes[address] += 1
        limit = options["limit"]
        before = int(options.get("before", self.tip + 1))
        slots = [slot for slot in self.extra if slot < before]
        if address == MARKET:
            top = (before - 1) // 10 * 10
            slots.extend(range(top, max(0, top - 10 * limit), -10))
        else:
            slots = [s for s in set(slots).union(self.edits) if s < before
                     and address in self.transaction(s)["transaction"]["message"]["accountKeys"]]
        return [dict(signature=str(s), slot=s, err=None, blockTime=None if self.missing_time else s // 100)
                for s in sorted(slots, reverse=True)[:limit]]

    def respond(self, call):
        method, params = call["method"], call["params"]
        if method == "getAccountInfo":
            result = dict(value=dict(owner=v.PROGRAM, data=[base64.b64encode(self.account).decode(), "base64"]))
        elif method == "getSignaturesForAddress":
            result = self.signatures(*params)
        elif method == "getBlock":
            slot, options = params
            assert options["transactionDetails"] == "signatures"
            assert options["maxSupportedTransactionVersion"] == 1
            self.blocks.append(slot)
            if self.refuse:
                return dict(id=call["id"], error={"code": -32601})
            sigs = [] if len(self.blocks) <= self.empty or slot % 10 else [str(slot + self.offset)]
            result = dict(signatures=sigs, blockTime=slot // 100 + self.skew)
        elif method == "getTransaction":
            slot = int(params[0])
            self.downloads.append(slot)
            result = self.transaction(slot)
        else:
            raise AssertionError(method)
        return dict(id=call["id"], result=result)

    def send(self, request, timeout):
        self.requests += 1
        if self.requests > 400:
            raise AssertionError("excessive HTTP requests")
        self.seconds += 0.4
        calls = json.loads(request.data)
        result = list(map(self.respond, calls)) if isinstance(calls, list) else self.respond(calls)
        return io.BytesIO(json.dumps(result).encode())

    def monotonic(self):
        return self.seconds

    def sleep(self, seconds):
        self.seconds += seconds


class Grid(Rollup):
    """Reuse decoded transactions while sliding the same history through page boundaries."""

    def __init__(self, irregular, next_season=False, reason=0):
        super().__init__((4000, 4122) if next_season else (4000,), idle=110, reason=reason)
        if not reason:
            # Five silent drawing ticks between the last sample and the bell.
            for slot in (412001, 412002):
                self.extra.remove(slot)
                self.extra.append(slot + 50)
                self.events[slot + 50] = self.events.pop(slot)
        if irregular:
            # Silent transactions can also separate the opening buy from the first sample.
            for slot in range(400004, 400009):
                self.extra.append(slot)
                self.events[slot] = []
        self.rows = self.signatures(MARKET, {"limit": 10000})
        self.decoded = {}
        for row in self.rows:
            slot = row["slot"]
            if irregular and slot % 20 == 10:
                row["slot"] -= 1
                row["signature"] = str(row["slot"])
            if slot in self.events:
                tx = transaction(row["slot"], self.events[slot])
                self.decoded[row["signature"]] = v.transaction_events(row, tx, MARKET)

    def call(self, method, params):
        assert method == "getSignaturesForAddress"
        return self.signatures(*params)

    def transactions(self, rows):
        self.fetched += len(rows)
        return [self.decoded.get(row["signature"], []) for row in rows]

    def verify_at(self, offset, size=1000):
        self.fetched = 0
        stream = (self.rows[i:i + size] for i in range(offset, len(self.rows), size))
        with patch.object(v, "transaction_events", lambda row, tx, address, indexed_by=None: tx):
            events = v.read_season(self, MARKET, 1, stream, None)
        return v.replay(1, events, v.Market(self.account, MARKET), v.DEFAULT_RPC)


class GridTests(unittest.TestCase):
    def test_idle_probe_just_before_last_sample_on_short_page(self):
        rpc = Grid(irregular=True, next_season=True)
        # Match the 998 successful transactions on the season 43 page.
        last = next(i for i, row in enumerate(rpc.rows) if row["slot"] == 412000)
        offset = (last - 301) % 998
        self.assertEqual(rpc.rows[last - 7]["slot"], 412052)
        self.assertEqual(rpc.verify_at(offset, 998)["status"], "verified")

    def test_every_page_offset(self):
        for irregular in (False, True):
            for next_season in (False, True):
                rpc = Grid(irregular, next_season)
                for offset in range(1000):
                    with self.subTest(irregular=irregular, next_season=next_season, offset=offset):
                        self.assertEqual(rpc.verify_at(offset)["status"], "verified")
                        self.assertLess(rpc.fetched, 2500)

    def test_probed_settlement_cannot_cross_the_next_season(self):
        rpc = Grid(irregular=True, next_season=True)
        settled = next(i for i, row in enumerate(rpc.rows) if row["slot"] == 412052)
        # Insert a contradictory season 2 tick between the last sample and the bell.
        row = rpc.rows[settled + 2]
        rpc.decoded[row["signature"]] = [dict(rpc.decoded["412220"][0], **row)]
        with self.assertRaisesRegex(v.Incomplete, "no complete range"):
            rpc.verify_at(settled % 100)

    def test_void_among_silent_ticks(self):
        # Coverage VOID on the neighbouring page, timeout six pages later.
        # At offset 90 the probe sees a harvest alone.
        for reason, offset in ((1, 200), (2, 0), (2, 90)):
            with self.subTest(reason=reason):
                rpc = Grid(irregular=True, reason=reason)
                self.assertEqual(rpc.verify_at(offset)["result"]["void_reason"], reason)
                self.assertLess(rpc.fetched, 2500)


class CliCase(unittest.TestCase):
    def check(self, rpc, *args, status=0, budget=60):
        with tempfile.TemporaryDirectory() as folder, patch.object(
            v.tempfile, "gettempdir", return_value=folder
        ), patch.object(v.urllib.request, "urlopen", rpc.send), patch.object(
            sys, "argv", ["verify.py", "--market", MARKET, *args]
        ), patch.object(v, "time", rpc), redirect_stdout(io.StringIO()) as out:
            actual = v.main()
        summary = f"{rpc.requests} requests, {len(rpc.downloads)} downloads, {rpc.seconds:.1f}s"
        self.assertEqual(actual, status, summary + "\n" + out.getvalue())
        self.assertLess(rpc.seconds, budget, summary)
        if status == 2:
            self.assertIn("INCOMPLETE HISTORY", out.getvalue())
        if status:
            self.assertNotIn("VERIFIED", out.getvalue())
        return out.getvalue()


class IdleTests(CliCase):
    def test_ten_idle_hours(self):
        rpc = Rollup()
        self.check(rpc, "--last", "1")
        self.assertLess(len(rpc.downloads), 2500)
        self.assertTrue(rpc.blocks)
        self.assertLess(rpc.indexes[MARKET], 15)
        self.assertGreater(rpc.blocks[0], (4000 + 720) * 100)

    def test_middle_season_between_two_idle_hours(self):
        rpc = Rollup((4000, 7720, 11440))
        output = self.check(rpc, "--season", "2", budget=120)
        self.assertIn("Season 2 VERIFIED", output)
        self.assertLess(rpc.indexes[MARKET], 20)
        self.assertLess(len(rpc.downloads), 2500)

    def test_expired_without_a_bell_before_a_long_gap(self):
        rpc = Rollup((4000, 40000), reason=2, idle=1800)
        slot = (4000 + 120) * 100 + 1
        rpc.extra.remove(slot)
        del rpc.events[slot]
        self.assertIn("VOID 2", self.check(rpc, "--season", "1", budget=120))
        self.assertLess(rpc.indexes[MARKET], 20)

    def test_no_block_time_in_signature_index(self):
        rpc = Rollup()
        rpc.missing_time = True
        self.check(rpc, "--last", "1")
        self.assertLess(rpc.indexes[MARKET], 15)

    def test_harvest_two_hours_late(self):
        rpc = Rollup(delay=7200)
        self.check(rpc, "--last", "1")
        self.assertIn(player(recording()[-1]["owner"]), rpc.indexes)
        self.assertLess(rpc.indexes[MARKET], 15)

    def test_auto_harvest_in_next_opening_while_latest_is_live(self):
        rpc = Rollup((4000, 11400))
        # A returning player buys again after a two-hour gap.
        original = (4000 + 120) * 100 + 102
        rpc.extra.remove(original)
        harvest = rpc.events.pop(original)[0]
        harvest["at"] = 11400
        rpc.events[1140001].insert(0, harvest)
        rpc.account[356] = 1
        rpc.tip = 1142000
        self.assertIn("Season 1 VERIFIED", self.check(rpc, "--last", "1"))
        self.assertIn(player(harvest["owner"]), rpc.indexes)

    def test_replay_still_rejects_bad_sample_and_delayed_payout(self):
        rpc = Rollup()
        del rpc.events[400000 + 900]
        self.assertIn("sample", self.check(rpc, "--last", "1", status=1))
        rpc = Rollup(delay=7200)
        rpc.events[max(rpc.events)][0]["payout"] += 1
        self.assertIn("payout", self.check(rpc, "--last", "1", status=1))

    def test_void(self):
        for reason in (1, 2):
            with self.subTest(reason=reason):
                rpc = Rollup(reason=reason)
                self.assertIn(f"VOID {reason}", self.check(rpc, "--last", "1"))

    def test_idle_page_edges_can_straddle_stale_ticks_in_a_void(self):
        rpc = Rollup(idle=79, reason=1)
        self.assertIn("990 reads", self.check(rpc, "--last", "1"))
        self.assertLess(len(rpc.downloads), 1250)

    def test_refused_blocks_fall_back_to_edge_probes(self):
        rpc = Rollup(idle=1800)
        rpc.refuse = True
        self.check(rpc, "--last", "1")
        self.assertGreater(len(set(rpc.blocks)), 1)
        self.assertLess(len(rpc.downloads), 2500)

    def test_empty_block_tries_neighbors(self):
        rpc = Rollup()
        rpc.empty = 1
        self.check(rpc, "--last", "1")
        self.assertGreater(len(set(rpc.blocks)), 1)
        self.assertLess(rpc.indexes[MARKET], 15)

    def test_all_neighbor_blocks_empty(self):
        rpc = Rollup(idle=1800)
        rpc.empty = 100
        self.check(rpc, "--last", "1")
        self.assertGreater(len(set(rpc.blocks)), 1)
        self.assertLess(len(rpc.downloads), 2500)

    def test_clipped_settlement_is_incomplete(self):
        rpc = Rollup()
        slot = (4000 + 120) * 100 + 2
        rpc.extra.remove(slot)
        del rpc.events[slot]
        output = self.check(rpc, "--last", "1", status=2)
        self.assertIn("season events found but no complete range", output)
        self.assertNotIn("no retained transactions", output)

    def test_missing_opening_does_not_download_the_preceding_idle_hour(self):
        rpc = Rollup()
        rpc.extra.remove(400001)
        del rpc.events[400001]
        output = self.check(rpc, "--last", "1", status=2)
        self.assertIn("season events found but no complete range", output)
        self.assertLess(len(rpc.downloads), 2500)

    def test_only_bell_index_retains_the_season(self):
        class Clipped(Rollup):
            def signatures(self, address, options):
                if address == MARKET and "before" in options:
                    return []
                return super().signatures(address, options)

        rpc = Clipped((4000, 7720))
        output = self.check(rpc, "--season", "1", status=2)
        self.assertIn("season events found but no complete range", output)

    def test_no_events_retained(self):
        rpc = Rollup(idle=20)
        rpc.events.clear()
        rpc.extra.clear()
        self.assertIn("no retained transactions", self.check(rpc, "--last", "1", status=2))

    def test_wrong_before_cursor_never_certifies(self):
        for offset in (-70000, 70000):
            with self.subTest(offset=offset):
                rpc = Rollup()
                rpc.offset = offset
                self.check(rpc, "--last", "1", status=2)
                self.assertTrue(rpc.blocks)

    def test_block_time_contradicts_requested_window(self):
        rpc = Rollup()
        rpc.skew = -700
        self.check(rpc, "--last", "1", status=2)

    def test_last_three_with_idle_gaps(self):
        rpc = Rollup((4000, 7720, 15100))
        output = self.check(rpc, "--last", "3", budget=180)
        self.assertEqual(output.count("VERIFIED"), 3)
        self.assertLess(rpc.indexes[MARKET], 40)
        self.assertLess(len(rpc.downloads), 7500)
