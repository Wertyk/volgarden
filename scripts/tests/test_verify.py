"""Recorded synthetic Anchor logs. One buy on each side, a partial sale,
two capped moves and a gap at the drawn second. Both harvests leave one unit.
"""
import base64
from contextlib import redirect_stdout
from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import verify as v

REC = json.loads((HERE / "season.json").read_text())
MARKET = "1" * 32


def account(reason=0):
    data = bytearray(3816)
    data[:8] = v.discriminator("account:Market")
    struct.pack_into("<Q", data, 184, 2)
    data[356] = 1  # already trading the next season
    struct.pack_into("<5QIBBBx", data, 2328, 1, 0, 500000 if reason else 828483,
                     0 if reason else 8791208791208, 4000000000000, 0,
                     0 if reason else 90, int(bool(reason)), reason)
    return v.Market(bytes(data), MARKET)


def recording(reason=0):
    encoded = [REC["opening"], *REC["trades"], *REC["ticks"][:99 if reason == 1 else 100]]
    if reason != 1:
        encoded.append(REC["request"])
    encoded.extend(REC[("normal", "coverage", "deadline")[reason]])
    events = []
    for i, line in enumerate(encoded):
        event = v.decode(line)
        if "owner" in event:
            event["player"] = "player-" + event["owner"]
        slot = 1 if i < 2 else i * 10
        event.update(slot=slot, signature=str(slot), network_fee=0)
        events.append(event)
    return events


def replay(events, market=None):
    return v.replay(1, events, market or account(), v.DEFAULT_RPC)


class SaveTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(folder.name)

    def check(self, events, address=v.DEFAULT_MARKET, market=None):
        market = market or account()
        market.addresses["market"] = address
        history = {1: [dict(event, market=address) for event in events]}
        args = ["verify.py", "--season", "1", "--market", address, "--save"]
        with patch.object(sys, "argv", args), patch.object(v, "Rpc"), patch.object(
            v.Market, "load", return_value=market
        ), patch.object(v, "collect", return_value=history), redirect_stdout(io.StringIO()) as out:
            return v.main(), out.getvalue()

    def test_save_finished_checks_only(self):
        path = Path("evidence/season-1.json")
        events = recording()
        self.assertEqual(self.check(events)[0], 0)
        verified = json.loads(path.read_text())
        self.assertEqual(verified["status"], "verified")
        self.assertEqual(verified["trust"], v.TRUST)
        self.assertEqual(set(verified["inputs"]["harvests"][0]), set(events[-2]) - {"player"})
        market = account()
        market.results[1]["k"] += 1
        self.assertEqual(self.check(events, market=market)[0], 1)
        saved = path.read_bytes()
        failed = json.loads(saved)
        self.assertEqual(failed["status"], "mismatch")
        self.assertIn("Market.k", failed["mismatches"][0])
        self.assertEqual(failed["ring"], "mismatch")
        for report in (verified, failed):
            self.assertEqual(datetime.fromisoformat(
                report["checked_at"].replace("Z", "+00:00")).tzinfo, timezone.utc)
            self.assertEqual(report["addresses"]["market"], v.DEFAULT_MARKET)
            self.assertIn("--season 1", report["command"])
        code, printed = self.check([])
        self.assertEqual(code, 2)
        self.assertIn("INCOMPLETE HISTORY", printed)
        self.assertEqual(path.read_bytes(), saved)

    def test_save_mismatch_during_transaction_checks(self):
        path = Path("evidence/season-1.json")
        self.assertEqual(self.check(recording())[0], 0)
        with patch.object(v, "snapshot", side_effect=v.Failure("transaction slot differs")):
            self.assertEqual(self.check(recording())[0], 1)
        failed = json.loads(path.read_text())
        self.assertEqual(failed["status"], "mismatch")
        self.assertEqual(failed["mismatches"], ["transaction slot differs"])
        self.assertEqual(failed["ring"], "unchecked")

    def test_save_separates_markets(self):
        self.assertEqual(self.check(recording())[0], 0)
        default = Path("evidence/season-1.json")
        saved = default.read_bytes()
        other = default.parent / MARKET / default.name
        events = recording()
        for code, status in [(0, "verified"), (1, "mismatch")]:
            self.assertEqual(self.check(events, MARKET)[0], code)
            self.assertEqual(default.read_bytes(), saved)
            report = json.loads(other.read_text())
            self.assertEqual(report["status"], status)
            self.assertIn(f"--market {MARKET}", report["command"])
            events[1]["fee"] += 1


class ReplayTests(unittest.TestCase):
    def test_opening_requires_recent_tick_even_with_fresh_publication(self):
        for age in (-1, 2):
            events = recording()
            events[0]["last_tick_at"] = events[0]["at"] - age
            with self.assertRaisesRegex(v.Failure, "opening tick"):
                replay(events)

    def test_legacy_opening_discloses_missing_observation_time(self):
        events = recording()
        original = base64.b64decode(REC["opening"])[:-8]
        prior = v.decode(base64.b64encode(original))
        events[0] = dict(prior, slot=1, signature="1", network_fee=0)
        proof = replay(events)
        self.assertIn("Legacy opening without a recorded observation time", proof["trust"])

    def test_checkpoints_reserves_and_dust(self):
        proof = replay(recording())
        self.assertEqual(proof["status"], "verified")
        self.assertEqual(proof["result"]["storm_ppm"], 828483)
        self.assertEqual(proof["result"]["dust"], 1)
        self.assertEqual(proof["metrics"]["trade_fee_units"], "209862")
        self.assertEqual(proof["metrics"]["median_tick_slots"], 10)
        self.assertEqual(proof["metrics"]["vrf_slots"], 10)

    def test_first_difference(self):
        for index, key in [(5, "price"), (1, "fee"), (2, "calm_reserve"),
                           (-3, "pool"), (-3, "escrow"), (-2, "payout"), (-1, "calm")]:
            with self.subTest(field=key):
                events = recording()
                events[index][key] += 1
                with self.assertRaisesRegex(v.Failure, "sum_sq" if key == "price" else key):
                    replay(events)

    def test_swapped_byte(self):
        events = recording()
        events[-3]["randomness"] = bytes([0, 1]) + bytes(30)
        with self.assertRaisesRegex(v.Failure, "bell"):
            replay(events)

    def test_missing_event(self):
        for index in (0, 1, 2, 3, 7, -5, -4, -3, -1):
            with self.subTest(index=index):
                events = recording()
                del events[index]
                with self.assertRaises(v.Failure):
                    replay(events)

    def test_missing_middle_sample_reports_first_gap(self):
        events = recording()
        del events[8]
        with self.assertRaisesRegex(v.Failure, "sample.*5.*6"):
            replay(events)

    def test_void(self):
        for reason in (1, 2):
            proof = replay(recording(reason), account(reason))
            self.assertEqual(proof["result"]["void_reason"], reason)
            self.assertEqual(proof["result"]["storm_ppm"], 500000)
            self.assertIsNone(proof["metrics"]["vrf_slots"])

    def test_ring_mismatch_and_overwrite(self):
        market = account()
        market.results[1]["k"] += 1
        with self.assertRaisesRegex(v.Failure, "Market.*k"):
            replay(recording(), market)
        market.results[1]["season_id"] = 33
        market.latest = 33
        self.assertEqual(replay(recording(), market)["ring"], "overwritten")

    def test_latest_idle_snapshot_compares_all_forward_filled_checkpoints(self):
        market = account()
        market.idle = True
        market.opened = 1000
        market.attempts = 1
        market.covered = market.samples = 100
        market.sum_sq = 800000000000000
        market.checkpoints = [(100000000, 0), (110000000, 400000000000000)]
        market.checkpoints.extend([(100000000, market.sum_sq)] * 118)
        self.assertEqual(replay(recording(), market)["status"], "verified")
        market.checkpoints[90] = (0, 0)
        with self.assertRaisesRegex(v.Failure, r"Market.checkpoints\[90\]"):
            replay(recording(), market)

    def test_delayed_retry_latency_and_missing_request(self):
        events = recording()
        retry = dict(events[-4], attempt=2, at=1135, slot=1045, signature="retry")
        for e in events[-3:]:
            e["at"] += 15
        events.insert(-3, retry)
        self.assertEqual(replay(events)["metrics"]["vrf_slots"], 10)
        del events[-5]
        with self.assertRaisesRegex(v.Failure, "attempt"):
            replay(events)

    def test_settlement_metrics_use_observed_slot_span(self):
        proof = replay(recording())
        metrics = proof["metrics"]
        self.assertAlmostEqual(metrics["estimated_ms_per_slot"], 120000 / 1049)
        self.assertEqual(metrics["estimated_median_tick_ms"], 1144)
        self.assertEqual(metrics["estimated_worst_tick_ms"], 1144)

    def test_pending_harvest_is_incomplete(self):
        market = account()
        market.results[1].update(open_positions=1, escrow=3547646)
        with self.assertRaises(v.Incomplete):
            replay(recording()[:-1], market)


class LogTests(unittest.TestCase):
    def test_entire_recording_through_transaction_parser(self):
        events = []
        recordings = [[REC["opening"], REC["trades"][0]]]
        recordings += [[line] for line in [
            *REC["trades"][1:], *REC["ticks"], REC["request"], *REC["normal"]]]
        for i, lines in enumerate(recordings):
            name = v.decode(lines[-1])["name"]
            kind = {"Ticked": "tick", "Traded": "buy", "BellRequested": "ring_bell",
                    "SeasonSettled": "on_bell", "Harvested": "harvest"}[name]
            args = b""
            owner = "payer"
            if name == "Traded":
                owner = v.base58(bytes([2 if i == 1 else 1]) * 32)
                kind = "sell" if i == 2 else "buy"
                args = struct.pack("<BQQ", int(i == 1), 2000000 if i == 2 else 10000000, 1)
            if name == "SeasonSettled":
                args = bytes([30]) + bytes(31) + struct.pack("<Q", 1)
            data = v.base58(v.discriminator("global:" + kind) + args)
            accounts = dict(tick=[1], harvest=[1, 4], buy=[0, 1, 4], sell=[0, 1, 4])
            ix = dict(programIdIndex=2, accounts=accounts.get(kind, [0, 1]), data=data)
            other, own = "Program Foreign", "Program " + v.PROGRAM
            spoof = "Program data: " + REC["normal"][0]
            logs = [other + " invoke [1]", spoof, own + " invoke [2]",
                    other + " invoke [3]", spoof, other + " success",
                    *["Program data: " + line for line in lines],
                    own + " success", spoof, other + " success"]
            meta = dict(logMessages=logs, err=None, fee=0,
                        innerInstructions=[dict(index=0, instructions=[ix])])
            player = "player-" + v.decode(lines[-1]).get("owner", "")
            msg = dict(accountKeys=[owner, MARKET, v.PROGRAM, "Foreign", player],
                       instructions=[dict(programIdIndex=3)])
            tx = dict(slot=i, meta=meta, transaction=dict(message=msg, signatures=[str(i)]))
            row = dict(slot=i, signature=str(i), err=None)
            events.extend(v.transaction_events(row, tx, MARKET))
            if name == "SeasonSettled":
                raw = bytearray(base64.b64decode(lines[-1]))
                raw[87] ^= 1  # last byte of randomness, outside the draw
                logs[6] = "Program data: " + base64.b64encode(raw).decode()
                with self.assertRaisesRegex(v.Failure, "randomness"):
                    v.transaction_events(row, tx, MARKET)
        self.assertEqual(replay(events)["result"]["dust"], 1)

    def test_foreign_nested_and_unscoped_data(self):
        spoof = "Program data: " + REC["normal"][0]
        other = "Program 11111111111111111111111111111111"
        own = "Program " + v.PROGRAM
        lines = [spoof, other + " invoke [1]", spoof, own + " invoke [2]",
                 other + " invoke [3]", spoof, other + " success",
                 "Program data: " + REC["ticks"][0], own + " success", spoof,
                 other + " success", spoof]
        self.assertEqual([e["name"] for e in v.read_logs(lines)], ["Ticked"])

    def test_corrupt_data_and_truncation(self):
        own = "Program " + v.PROGRAM
        with self.assertRaises(v.Failure):
            v.read_logs([own + " invoke [1]", "Program data: AA==", own + " success"])
        with self.assertRaises(v.Incomplete):
            v.read_logs([own + " invoke [1]", "Log truncated"])

    def test_callback_binds_even_unused_bytes(self):
        event = recording()[-3]
        ix = v.discriminator("global:on_bell") + event["randomness"] + struct.pack("<Q", 1)
        v.check_instruction(ix, ["identity", MARKET], [event])
        event["randomness"] = event["randomness"][:-1] + b"\x01"
        with self.assertRaisesRegex(v.Failure, "randomness"):
            v.check_instruction(ix, ["identity", MARKET], [event])


class HistoryTests(unittest.TestCase):
    def test_harvest_after_first_page_refreshes_history_with_the_ring(self):
        before, after = account(), account()
        before.results[1].update(open_positions=1, escrow=3547646)
        history = [{1: recording()[:-1]}, {1: recording()}]
        with patch.object(v, "collect", side_effect=history), patch.object(
            v.Market, "load", return_value=after
        ):
            market, events = v.snapshot(None, MARKET, [1], before)
        self.assertEqual(replay(events[1], market)["status"], "verified")

    def test_paging_and_first_missing_transaction(self):
        class Pages:
            def call(self, method, params):
                self.method = method
                before = params[1].get("before")
                if before == "a":
                    return []
                signatures = "a" if before else "cb"
                return [{"signature": s, "slot": ord(s), "err": None} for s in signatures]

        pages = Pages()
        items = [row for page in v.pages(pages, MARKET) for row in page]
        self.assertEqual(pages.method, "getSignaturesForAddress")
        self.assertEqual([row["signature"] for row in items], list("cba"))
        with self.assertRaisesRegex(v.Incomplete, "transaction c"):
            v.transaction_events(items[0], None, MARKET)

    def test_retry_reordered_batch_and_cached_repeat(self):
        def tx(sig):
            return {"transaction": {"signatures": [sig]}, "meta": {"logMessages": []}}

        body = [{"id": 1, "result": tx("b")}, {"id": 0, "result": tx("a")}]
        rows = [{"signature": "a"}, {"signature": "b"}]
        with tempfile.TemporaryDirectory() as folder, patch.object(
            v.tempfile, "gettempdir", return_value=folder
        ), patch.object(v.time, "sleep"), patch.object(
            v.urllib.request, "urlopen", side_effect=[OSError(), io.BytesIO(json.dumps(body).encode())]
        ) as send:
            rpc = v.Rpc("http://localhost")
            try:
                self.assertEqual(rpc.transactions(rows), [tx("a"), tx("b")])
                self.assertEqual(rpc.transactions(rows), [tx("a"), tx("b")])
                self.assertEqual(send.call_count, 2)
                for call in json.loads(send.call_args.args[0].data):
                    self.assertEqual(call["params"][1]["maxSupportedTransactionVersion"], 1)
            finally:
                rpc.db.close()

    def test_deferred_harvest_and_event_order_across_pages(self):
        events = recording()
        later = dict(events[4], season_id=2, slot=1120, signature="1120")
        # A later season starts between settlement and this season's final harvest.
        txs = [[events[-1]], [later], *[[e] for e in events[-2:1:-1]], events[:2]]
        txs[0][0].update(slot=1130, signature="1130")
        rows = [dict(signature=tx[0]["signature"], slot=tx[0]["slot"], err=None) for tx in txs]
        index = {row["signature"]: tx for row, tx in zip(rows, txs)}

        class Chain:
            def call(self, method, params):
                before = params[1].get("before")
                if not before:
                    return rows[:2]
                if before == "1120":
                    return rows[2:25]
                return rows[25:]

            def transactions(self, batch):
                return [index[row["signature"]] for row in batch]

        with patch.object(v, "transaction_events", side_effect=lambda row, tx, addr: tx):
            history = v.collect(Chain(), MARKET, [1])
        self.assertEqual(history[1], events)
        self.assertEqual(replay(history[1])["status"], "verified")


if __name__ == "__main__":
    unittest.main()
