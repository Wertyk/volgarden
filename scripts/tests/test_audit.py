"""Offline CLI regressions. Mutate the instruction independently of its logs and result ring."""
import struct

from test_idle import CALLBACK, IDENTITY, CliCase, Rollup, player, v


def instruction(kind, accounts, args=b""):
    def apply(message):
        if kind == "on_bell":
            message["accountKeys"][0] = CALLBACK
        if kind == "ring_bell":
            message["accountKeys"][accounts[2]] = IDENTITY
        message["instructions"][0].update(
            accounts=accounts, data=v.base58(v.discriminator("global:" + kind) + args))
    return apply


def callback(rpc, slot, word, season=1):
    if slot not in rpc.events:
        rpc.events[slot] = []
        rpc.extra.append(slot)
    rpc.edits[slot] = instruction("on_bell", [0, 1], struct.pack("<32sQ", word.to_bytes(32, "little"), season))


def move_end(rpc, old, new):
    for offset in (0, 100, 101):
        events = rpc.events.pop(old + offset)
        events[0]["at"] += new // 100 - old // 100
        rpc.events[new + offset] = events
    rpc.extra = sorted(s for s in rpc.events if s % 10)


def retry():
    rpc = Rollup(idle=20)
    move_end(rpc, 412002, 413503)
    rpc.events[413501] = [dict(rpc.events[412001][0], attempt=2, at=4135)]
    rpc.extra.append(413501)
    struct.pack_into("<Q", rpc.account, 128, 2)
    rpc.events[413503][0]["randomness"] = bytes(32)
    return rpc


def sleeping(idle):
    rpc = Rollup(reason=2)
    del rpc.events[412001]
    struct.pack_into("<Q", rpc.account, 128, 0)
    move_end(rpc, 472002, 760002)
    rpc.tip = 760002 + idle * 100
    return rpc


class AuditTests(CliCase):
    def test_first_response_after_retry_cannot_disappear(self):
        rpc = retry()
        callback(rpc, 413502, 1)
        output = self.check(rpc, "--season", "1", status=1)
        self.assertIn(413502, rpc.downloads)
        self.assertIn("on_bell", output)

    def test_coverage_void_requires_ring_bell(self):
        for kind in ("void_season", "on_bell"):
            with self.subTest(kind=kind):
                rpc = Rollup(reason=1)
                if kind == "on_bell":
                    callback(rpc, 412002, 1)
                else:
                    rpc.edits[412002] = instruction(kind, [1])
                self.assertIn(kind, self.check(rpc, "--season", "1", status=1))

    def test_ignored_callbacks_live_wrong_season_and_idle(self):
        rpc = retry()
        callback(rpc, 400009, 1)
        callback(rpc, 413502, 1, season=2)
        callback(rpc, 413504, 1)
        self.assertIn("bell 90", self.check(rpc, "--season", "1"))
        for slot in (400009, 413502, 413504):
            self.assertIn(slot, rpc.downloads)

    def test_deadline_precedes_live_and_drawing_checks(self):
        for requested in (False, True):
            for kind in ("void_season", "ring_bell", "on_bell"):
                with self.subTest(requested=requested, kind=kind):
                    rpc = Rollup(reason=2)
                    if not requested:
                        rpc.extra.remove(412001)
                        del rpc.events[412001]
                        struct.pack_into("<Q", rpc.account, 128, 0)
                    if kind == "on_bell":
                        callback(rpc, 472002, 1)
                    elif kind == "ring_bell":
                        rpc.edits[472002] = instruction(kind, [0, 1, 2])
                    self.assertIn("VOID 2", self.check(rpc, "--season", "1"))

    def test_swapped_harvest_players(self):
        rpc = Rollup()
        for slot, other in ((412102, 412103), (412103, 412102)):
            wrong = player(rpc.events[other][0]["owner"])
            rpc.edits[slot] = key_at(2, wrong)
        self.assertIn("player", self.check(rpc, "--season", "1", status=1))

    def test_one_hour_sleep(self):
        for idle in (2, 36000):
            with self.subTest(idle=idle):
                rpc = sleeping(idle)
                output = self.check(rpc, "--season", "1")
                self.assertIn("VOID 2", output)
                self.assertIn("ring matched", output)
                self.assertIn(760002, rpc.downloads)
                self.assertLess(len(rpc.downloads), 1300)
                self.assertLess(sum(rpc.indexes.values()), 25)

    def test_middle_season_woken_by_ring_bell(self):
        rpc = Rollup((4000, 8000), idle=1000, reason=2)
        del rpc.events[412001]
        move_end(rpc, 472002, 760002)
        rpc.edits[760002] = instruction("ring_bell", [0, 1, 2])
        self.assertIn("VOID 2", self.check(rpc, "--season", "1"))
        self.assertLess(sum(rpc.indexes.values()), 25)

    def test_usual_season_budget(self):
        rpc = Rollup()
        self.check(rpc, "--season", "1", budget=35)
        self.assertLess(len(rpc.downloads), 1300)

    def test_discloses_opening_inputs_and_recorded_prices(self):
        output = self.check(Rollup(idle=2), "--season", "1")
        self.assertEqual(
            output.splitlines()[0],
            "Trust: Rollup transaction history and account state · "
            "Oracle prices and publication times as the program logged them · "
            "The program’s VRF signature check · "
            "What the season opened with: pool deposit, fee, memory, strike factor and background rate",
        )

    def test_silent_live_callback_with_no_index_time(self):
        for slot, status in ((450001, 0), (750001, 2)):
            with self.subTest(slot=slot):
                rpc = sleeping(36000)
                rpc.missing_time = True
                callback(rpc, slot, 1)
                self.check(rpc, "--season", "1", status=status)
                self.assertIn(slot, rpc.blocks)


def key_at(index, key):
    def edit(message):
        message["accountKeys"][index] = key
    return edit


def exit_player(owner, account):
    def edit(message):
        key_at(0, owner)(message)
        key_at(2, account)(message)
        instruction("exit", [0, 1, 2])(message)
    return edit


def trade_data(amount=10000000, minimum=1):
    return instruction("buy", [0, 1, 2], struct.pack("<BQQ", 1, amount, minimum))


def mutations():
    """Each case changes one part of an otherwise matching proof."""
    rpc = Rollup(idle=2)
    first, second = [rpc.events[slot][0]["owner"] for slot in (412102, 412103)]
    for slot, name in ((400070, "sample"), (412001, "request"), (412002, "settlement"),
                       (412103, "harvest")):
        rpc = Rollup(idle=2)
        del rpc.events[slot]
        if slot in rpc.extra:
            rpc.extra.remove(slot)
        yield "drop " + name, rpc, 2 if name == "settlement" else 1

    for slot, name in ((400070, "sample"), (412001, "request"), (412002, "settlement"),
                       (412103, "harvest")):
        rpc = Rollup(idle=2)
        extra = 400071 if slot == 400070 else slot + 5
        rpc.events[extra] = rpc.events[slot]
        rpc.extra.append(extra)
        yield "duplicate " + name, rpc, 1

    for a, b, name, status in ((400070, 400080, "samples", 1), (412001, 412002, "request and response", 1),
                               (412102, 412103, "independent harvests", 0)):
        rpc = Rollup(idle=2)
        rpc.events[a], rpc.events[b] = rpc.events[b], rpc.events[a]
        yield "swap " + name, rpc, status

    for slot, edit, name in (
        (400002, instruction("buy", [0, 1], struct.pack("<BQQ", 1, 10000000, 1)), "missing trade player"),
        (412102, instruction("harvest", [1]), "missing harvest player"),
        (400003, key_at(2, "another-player"), "sell player changed"),
        (400002, key_at(2, player(first)), "two owners share player"),
        (412102, exit_player(second, player(first)), "wrong exit owner"),
        (412102, exit_player(first, player(second)), "wrong exit player"),
        (400002, key_at(0, first), "wrong buy owner"),
        (400002, trade_data(amount=10000001), "buy input"),
        (400002, trade_data(minimum=20683928), "excess minimum"),
        (412002, instruction("on_bell", [0, 1], struct.pack("<32sQ", bytes(32), 1)), "callback bytes"),
        (412002, instruction("on_bell", [0, 1], struct.pack("<32sQ", bytes([30]), 2)), "callback season"),
        (412102, instruction("harvest", [1, -2]), "negative player index"),
    ):
        rpc = Rollup(idle=2)
        rpc.edits[slot] = edit
        yield name, rpc, 1

    for readonly in (True, False):
        rpc = Rollup(idle=2)
        rpc.edits[412102] = lambda msg: msg.update(header=dict(
            numRequiredSignatures=1, numReadonlySignedAccounts=0, numReadonlyUnsignedAccounts=1 + int(readonly)))
        yield "readonly player" if readonly else "writable player", rpc, int(readonly)

    for wrong in (True, False):
        rpc = Rollup((4000, 4122), idle=20)
        rpc.extra.remove(412102)
        harvest = rpc.events.pop(412102)[0]
        harvest["at"] = 4122
        rpc.events[412201].insert(0, harvest)
        if wrong:
            rpc.edits[412201] = key_at(2, player(second))
        yield "wrong inline player" if wrong else "valid inline player", rpc, int(wrong)

    rpc = Rollup(idle=2)
    rpc.edits[412102] = exit_player(first, player(first))
    yield "valid exit", rpc, 0
    rpc = Rollup(idle=2)
    rpc.edits[400002] = trade_data(minimum=20683927)
    yield "minimum at actual output", rpc, 0

    rpc = Rollup(idle=2)
    rpc.events[400055] = [dict(rpc.events[400050][0], season_id=2)]
    rpc.extra.append(400055)
    yield "interleaved season", rpc, 1
    rpc = Rollup(idle=2)
    rpc.events[400055] = []
    rpc.extra.append(400055)
    rpc.edits[400055] = exit_player(first, player(first))
    yield "silent exit with position", rpc, 1
    rpc = Rollup(idle=2)
    rpc.events[400055] = []
    rpc.extra.append(400055)
    rpc.edits[400055] = instruction("set_config", [0, 1], struct.pack("<IQIQ", 600, 2000000, 10000, 100000000))
    yield "configuration during trading", rpc, 1

    rpc = Rollup(idle=2)
    rpc.events[400003][0]["at"] += 1
    yield "time regression", rpc, 1
    rpc = retry()
    rpc.events[413501][0]["at"] -= 1
    yield "retry one second early", rpc, 1
    rpc = Rollup(idle=2)
    rpc.events[412104] = rpc.events.pop(412002)
    rpc.extra.remove(412002)
    rpc.extra.append(412104)
    yield "settlement slot after harvest", rpc, 1
    rpc = Rollup(idle=2)
    rpc.events[412003] = rpc.events.pop(412002)
    rpc.extra.remove(412002)
    rpc.extra.append(412003)
    yield "response one slot later", rpc, 0

    rpc = Rollup(reason=2)
    rpc.edits[451000] = instruction("on_bell", [0, 1], struct.pack("<32sQ", bytes([1]), 1))
    yield "silent callback in drawing gap", rpc, 1
    rpc = sleeping(2)
    callback(rpc, 750001, 1)
    yield "silent callback after expiry", rpc, 2


class MutationTests(CliCase):
    def test_instruction_and_history_mutations(self):
        for name, rpc, status in mutations():
            with self.subTest(name=name):
                self.check(rpc, "--season", "1", status=status)


class OrderTests(CliCase):
    def test_multiple_calls_in_one_transaction(self):
        class Pair(Rollup):
            def transaction(self, slot):
                tx = super().transaction(slot)
                if slot == 412002:
                    message = tx["transaction"]["message"]
                    logs = tx["meta"]["logMessages"]
                    silent = dict(message["instructions"][0], data=v.base58(
                        v.discriminator("global:on_bell") + struct.pack("<32sQ", bytes([1]), 1)))
                    message["instructions"].insert(0 if before else 1, silent)
                    index = 0 if before else len(logs)
                    logs[index:index] = [logs[0], logs[-1]]
                return tx

        for before in (True, False):
            with self.subTest(before=before):
                self.check(Pair(idle=2), "--season", "1", status=int(before))

    def test_same_slot_cannot_advance_clock(self):
        class Combined(Rollup):
            def transaction(self, slot):
                tx = super().transaction(slot)
                if slot == 412102:
                    other = super().transaction(412103)
                    msg = tx["transaction"]["message"]
                    msg["accountKeys"].append(other["transaction"]["message"]["accountKeys"][2])
                    msg["instructions"].append(dict(msg["instructions"][0], accounts=[1, 4]))
                    tx["meta"]["logMessages"].extend(other["meta"]["logMessages"])
                return tx

        for delta in (0, 1):
            with self.subTest(delta=delta):
                rpc = Combined(idle=2)
                rpc.extra.remove(412103)
                rpc.events[412103][0]["at"] += delta
                self.check(rpc, "--season", "1", status=delta)

    def test_sparse_hits_follow_block_order(self):
        class Block:
            def call(self, method, params):
                return {"signatures": ["request", "response"]}

        events = [{"signature": key, "slot": 100} for key in ("response", "request")]
        ordered = v.ordered_history(Block(), {e["signature"]: [e] for e in events}, [])
        self.assertEqual(list(ordered), events[::-1])

    def test_late_timeout_uses_earliest_harvest(self):
        rpc = sleeping(36000)
        first = rpc.events.pop(760102)
        first[0]["at"] += 7200
        rpc.events[1480102] = first
        rpc.extra.remove(760102)
        rpc.extra.append(1480102)
        self.check(rpc, "--season", "1")
        self.assertLess(sum(rpc.indexes.values()), 25)

    def test_player_from_address_lookup_table(self):
        class Loaded(Rollup):
            def transaction(self, slot):
                tx = super().transaction(slot)
                if slot == 412102:
                    msg = tx["transaction"]["message"]
                    account = msg["accountKeys"].pop(2)
                    msg["instructions"][0].update(programIdIndex=2, accounts=[1, 3])
                    tx["meta"]["loadedAddresses"] = {access: [account]}
                return tx

        for access in ("readonly", "writable"):
            with self.subTest(access=access):
                self.check(Loaded(idle=2), "--season", "1", status=int(access == "readonly"))

    def test_silent_call_does_not_replace_a_required_settlement(self):
        rpc = retry()
        callback(rpc, 413502, 1)
        rpc.extra.remove(413503)
        del rpc.events[413503]
        self.assertIn("on_bell", self.check(rpc, "--season", "1", status=1))
