mod constraints;
mod support;
use hydra_api::instruction::ephemeral as hydra;
use magicsvm::TransactionTarget::{Base, Ephemeral as Er};
use solana_address::Address;
use solana_instruction::error::InstructionError;
use solana_transaction_error::TransactionError::InstructionError as Failed;
use support::layout::View;
use support::*;

#[test]
fn full_season_and_withdrawal() {
    let mut r = Run::new();
    r.refuses(Base, ADMIN, r.init(), 0); // System program: AccountAlreadyInUse
    r.send(Er, ADMIN, r.call("set_config", ADMIN, &config(600)));
    r.refuses(
        Er,
        BOB,
        r.custom("set_config", BOB, &config(600), &[("admin", r.key(BOB))]),
        2001,
    );
    r.warm();
    r.join(ALICE);
    r.join(BOB);
    r.refuses(Base, ADMIN, r.join_ix(ALICE), 0);
    let dest = r.destination();
    r.refuses(
        Base,
        ADMIN,
        r.call("withdraw", ALICE, &DEW.to_le_bytes()),
        3007,
    );
    assert_eq!(r.vm.get_balance(&r.key(ALICE)).unwrap_or_default(), 0);
    r.refuses(
        Er,
        ALICE,
        r.call("buy", ALICE, &order(0, DEW, u64::MAX)),
        6019,
    );
    r.buy(ALICE, 0);
    r.buy(BOB, 1);
    r.refuses(Er, ADMIN, r.call("set_config", ADMIN, &config(600)), 6100);
    r.refuses(
        Er,
        ALICE,
        r.call("sell", ALICE, &order(0, DEW, u64::MAX)),
        6019,
    );
    r.send(Er, ALICE, r.call("sell", ALICE, &order(0, 35 * DEW + 7, 1)));
    r.refuses(Er, ALICE, r.call("exit", ALICE, &[]), 6022);
    r.cover();
    r.bell();
    r.refuses(
        Er,
        ADMIN,
        r.custom(
            "on_bell",
            ADMIN,
            &[&[7; 32][..], &1u64.to_le_bytes()].concat(),
            &[("vrf_program_identity", r.key(ADMIN))],
        ),
        2012,
    );
    r.callbacks(1);
    budget("harvest", r.send(Er, KEEPER, r.call("harvest", ALICE, &[])));
    let balance = r.balance(ALICE);
    r.refuses(Er, KEEPER, r.call("harvest", ALICE, &[]), 6020);
    assert_eq!(r.balance(ALICE), balance);
    r.send(Er, ALICE, r.call("exit", ALICE, &[]));
    r.finish_dlp_cleanup(ALICE);
    r.refuses(
        Base,
        ADMIN,
        r.custom(
            "withdraw",
            KEEPER,
            &DEW.to_le_bytes(),
            &[("player", r.g.players[ALICE])],
        ),
        2006,
    );
    r.refuses(
        Base,
        ADMIN,
        r.call("withdraw", ALICE, &(balance + 1).to_le_bytes()),
        6017,
    );
    r.refuses(
        Base,
        ADMIN,
        r.custom(
            "withdraw",
            ALICE,
            &DEW.to_le_bytes(),
            &[("destination", r.g.vault)],
        ),
        2040,
    );
    r.send(Base, ADMIN, r.call("withdraw", ALICE, &DEW.to_le_bytes()));
    assert_eq!(r.tokens(dest), DEW);
    assert_eq!(r.balance(ALICE), balance - DEW);
    assert_eq!(r.vm.get_account(&r.g.players[ALICE]).unwrap().owner, ID);
    r.refuses(
        Base,
        ADMIN,
        r.custom("rejoin", ALICE, &[], &[("owner", r.key(BOB))]),
        2006,
    );
    r.send(Base, ADMIN, r.call("rejoin", ALICE, &[]));
    r.assert_delegated(r.g.players[ALICE]);
    assert_eq!(r.balance(ALICE), balance - DEW);
    budget("buy opening with harvest", r.buy(BOB, 1));
    r.buy(ALICE, 0);
    assert_eq!(r.field("state.season_id"), 2);
    for _ in 0..10 {
        r.send(Er, ADMIN, r.call("commit_market", ADMIN, &[]));
        assert_eq!(r.vm.get_account(&r.g.market).unwrap().data, r.market());
    }
    r.refuses(Er, ADMIN, r.call("commit_market", ADMIN, &[]), 6104);
}

#[test]
fn replay_from_public_logs() {
    let mut r = Run::new();
    r.warm();
    r.join(ALICE);
    r.join(BOB);
    r.buy(ALICE, 0);
    r.buy(BOB, 1);
    r.send(Er, BOB, r.call("sell", BOB, &order(1, 11 * DEW + 9, 1)));
    for s in 0..120 {
        if s % 11 == 3 {
            r.advance(0, 1);
            continue;
        }
        r.tick(i64::from(s != 0), 50_000 + s % 4);
        r.advance(10, 0);
        r.publish(50_003 + s % 7, -2, ORACLE);
        r.trigger(0);
    }
    r.advance(0, 1);
    // Select a skipped second so the verifier must forward-fill a checkpoint.
    let mut randomness = [0; 32];
    randomness[0] = 1;
    r.vm.set_vrf_randomness(Some(randomness));
    r.bell();
    r.callbacks(1);
    r.send(Er, KEEPER, r.call("harvest", ALICE, &[]));
    r.send(Er, BOB, r.call("exit", BOB, &[]));
    assert_eq!(r.vm.get_account(&r.g.players[BOB]).unwrap().owner, ID);
    let events = support::replay::events(&r.logs);
    let count = |kind| events.iter().filter(|(name, _)| *name == kind).count();
    assert_eq!(count("Ticked"), 2 * (120 - 11));
    assert_eq!(
        (
            count("Traded"),
            count("BellRequested"),
            count("SeasonSettled"),
            count("Harvested")
        ),
        (3, 1, 1, 2)
    );
    for (name, data) in &events {
        let event = View(name, data);
        assert!(event.n("at") > 0);
        if *name == "SeasonOpened" {
            assert_eq!(event.n("published_at"), event.n("at"));
            assert_eq!(event.n("measured_seconds"), 300);
            assert_eq!(event.n("rate_window"), 600);
        }
        if *name == "SeasonSettled" {
            assert_eq!(event.n("samples"), 218);
            assert_eq!(event.n("covered_seconds"), 109);
            assert_eq!(event.n("void_reason"), 0);
        }
    }
    for (name, field, value) in [
        ("SeasonOpened", "last_tick_at", 0),
        ("SeasonOpened", "published_at", 0),
        ("Ticked", "publish_time", 0),
        ("Ticked", "at", 0),
        ("Traded", "at", 0),
        ("SeasonSettled", "samples", 0),
        ("SeasonSettled", "at", r.clock.unix_timestamp + 720),
        ("BellRequested", "at", r.clock.unix_timestamp + 720),
        ("Harvested", "at", 0),
    ] {
        support::replay::reject_change(&r.logs, name, field, value);
    }
    support::replay::verify(&r.logs);
}

#[test]
fn missing_coverage_timeout_and_late_callbacks() {
    let mut r = Run::new();
    r.warm();
    r.join(ALICE);
    r.buy(ALICE, 0);
    r.advance(0, 120);
    r.bell();
    r.callbacks(0);
    assert_void(&r, 1);
    r.tick(1, 50_001);
    r.buy(ALICE, 1);
    r.cover();
    r.bell();
    r.refuses(Er, KEEPER, r.call("void_season", KEEPER, &[]), 6028);
    r.advance(0, 600);
    r.send(Er, KEEPER, r.call("void_season", KEEPER, &[]));
    assert_void(&r, 2);
    r.tick(1, 50_001);
    r.buy(ALICE, 0);
    r.cover();
    // MagicSVM delivers every request at the observed slot + 1. Offset the
    // mock slot on attempt one to model an oracle that delivers it last.
    // The program uses Unix time for the retry and timeout, which only advances.
    let mut delayed = r.clock.clone();
    delayed.slot += 2;
    r.vm.set_sysvar(&delayed);
    r.bell();
    let drawing = r.market();
    r.callbacks(1); // Timed-out season two, while season three is drawing.
    assert_eq!(r.market(), drawing);
    r.refuses(Er, KEEPER, r.call("ring_bell", KEEPER, &[]), 6026);
    r.advance(0, 15);
    r.bell();
    assert_eq!(r.field("bell_attempt"), 2);
    r.vm.set_vrf_randomness(Some([37; 32]));
    r.callbacks(1); // Retry wins.
    let paid = r.market();
    assert_eq!(r.field("state.phase"), 0);
    r.vm.set_vrf_randomness(Some([19; 32]));
    r.callbacks(1); // Attempt one arrives late.
    assert_eq!(r.market(), paid);
    assert_void(&r, 2);
    assert_eq!(r.field("state.phase"), 0);
    let events = support::replay::events(&r.logs);
    let settled: Vec<_> = events
        .iter()
        .filter(|(name, _)| *name == "SeasonSettled")
        .collect();
    assert_eq!(settled.len(), 3);
    assert_eq!(View("SeasonSettled", &settled[2].1).n("season_id"), 3);
    assert_eq!(View("SeasonSettled", &settled[2].1).n("void"), 0);
    assert_eq!(
        View("SeasonSettled", &settled[2].1).bytes("randomness"),
        &[37; 32]
    );
    let attempts: Vec<_> = events
        .iter()
        .filter(|(name, _)| *name == "BellRequested")
        .map(|(_, data)| {
            let e = View("BellRequested", data);
            (e.n("season_id"), e.n("attempt"))
        })
        .collect();
    assert_eq!(attempts, [(2, 1), (3, 1), (3, 2)]);
}
fn assert_void(r: &Run, id: usize) {
    let data = r.market();
    let results = View("Market", &data[8..]).bytes("state.results");
    let result = View("SeasonResult", &results[id * 48..]);
    assert_eq!(result.n("season_id"), id as u64);
    assert_eq!(result.n("void"), 1);
    assert_eq!(result.n("storm_ppm"), 500_000);
}

#[test]
fn scheduled_price_age_boundaries() {
    let mut r = Run::new();
    for (age, samples, stale) in [(-2, 1, 0), (-3, 1, 1), (5, 2, 1), (6, 2, 2)] {
        r.advance(10, 1);
        r.publish(50_000, age, ORACLE);
        r.trigger(0);
        assert_eq!(r.field("last_tick_slot"), r.clock.slot);
        assert_eq!(r.field("state.meter.samples"), samples, "age {age}");
        assert_eq!(r.field("state.meter.stale_ticks"), stale, "age {age}");
    }
}

#[test]
fn crank_authentication_recovery_and_gap_budget() {
    let mut r = Run::new();
    assert_eq!(
        r.transact(Er, ADMIN, &[r.call("tick", ADMIN, &[])]),
        Err(Failed(0, InstructionError::IncorrectAuthority))
    );
    r.tick(1, 50_000);
    budget("tick idle", r.tick(1, 50_001));
    budget("tick gap > 600", r.tick(602, 50_100));
    // Also cover the maximum window from a cold start, when every gap
    // step still increments the smoothing denominator.
    let mut cold = Run::new();
    cold.send(Er, ADMIN, cold.call("set_config", ADMIN, &config(1800)));
    cold.tick(1, 50_000);
    cold.tick(1, 50_001);
    budget("tick gap > 1800", cold.tick(1802, 50_100));
    assert_eq!(cold.field("state.meter.n"), 1800);
    let samples = r.field("state.meter.samples");
    for (price, age, owner) in [
        (0, 0, ORACLE),
        (500, 6, ORACLE),
        (500, 0, ID),
        (500, -3, ORACLE),
    ] {
        r.advance(10, 1);
        r.publish(price, age, owner);
        r.trigger(0);
    }
    assert_eq!(r.field("state.meter.samples"), samples);
    assert_eq!(r.field("state.meter.stale_ticks"), 4);
    r.advance(99, 1);
    r.refuses(Er, ADMIN, r.call("tick_fallback", ADMIN, &[]), 6102);
    r.advance(1, 0);
    r.publish(560, 0, ID);
    r.refuses(Er, ADMIN, r.call("tick_fallback", ADMIN, &[]), 2004);
    r.publish(560, 0, ORACLE);
    r.refuses(
        Er,
        ALICE,
        r.custom("tick_fallback", ALICE, &[], &[("admin", r.key(ALICE))]),
        2001,
    );
    let wrong = Address::new_unique();
    r.vm.set_account(wrong, r.vm.get_account(&FEED).unwrap())
        .unwrap();
    r.refuses(
        Er,
        ADMIN,
        r.custom("tick_fallback", ADMIN, &[], &[("feed", wrong)]),
        2001,
    );
    r.send(Er, ADMIN, r.call("tick_fallback", ADMIN, &[]));
    assert_eq!(r.field("state.meter.samples"), samples + 1);
    r.send(Er, ADMIN, r.manage("cancel_tick", 0));
    r.send(Er, ADMIN, r.manage("schedule_tick", 1));
    r.advance(10, 0);
    r.trigger(1);
    let mut vanished = r.vm.ephemeral().get_account(&r.g.crank(1)).unwrap();
    vanished.lamports = 0;
    vanished.data.clear();
    vanished.owner = Address::default();
    r.vm.ephemeral_mut()
        .set_account(r.g.crank(1), vanished)
        .unwrap();
    r.send(Er, ADMIN, r.manage("cancel_tick", 1));
    r.send(Er, ADMIN, r.manage("schedule_tick", 2));
    r.advance(10, 0);
    r.trigger(2);
}

#[test]
fn market_isolation() {
    let mut r = Run::new();
    r.join(ALICE);
    let first = r.g;
    r.warm();
    r.buy(ALICE, 0);
    r.advance(0, 120);
    r.bell();
    assert_void(&r, 1);
    r.vm.airdrop(&r.key(BOB), 1_000_000_000).unwrap();
    r.start(BOB);
    let second = r.g;
    r.join(ALICE);
    r.advance(10, 1);
    let cross = [
        hydra::trigger(first.crank(0), r.key(ADMIN)),
        r.call("tick", ADMIN, &[]),
    ];
    // Hydra validates the scheduled instruction before invoking VolGarden.
    assert_eq!(
        r.transact(Er, ADMIN, &cross),
        Err(Failed(0, InstructionError::Custom(7)))
    );
    // Let Hydra match its own schedule, but require a different crank in VolGarden.
    r.set_field(second.market, "crank", first.crank(0).as_ref());
    assert_eq!(
        r.transact(
            Er,
            ADMIN,
            &[
                hydra::trigger(second.crank(0), r.key(ADMIN)),
                r.call("tick", ADMIN, &[])
            ]
        ),
        Err(Failed(1, InstructionError::IncorrectAuthority))
    );
    r.set_field(second.market, "crank", second.crank(0).as_ref());
    r.warm();
    r.refuses(
        Er,
        ALICE,
        r.custom(
            "buy",
            ALICE,
            &order(0, DEW, 0),
            &[("player", first.players[ALICE])],
        ),
        2006,
    );
    r.buy(ALICE, 0);
    r.cover();
    r.vm.set_vrf_randomness(Some([0; 32]));
    r.bell();
    r.callbacks(1);
    // Both positions now have a claim against season 1. Only the first is void.
    let data = r.market();
    let results = View("Market", &data[8..]).bytes("state.results");
    let result = View("SeasonResult", &results[48..]);
    assert_eq!(result.n("season_id"), 1);
    assert_eq!(result.n("void"), 0);
    assert_ne!(result.n("storm_ppm"), 500_000);
    r.refuses(
        Er,
        KEEPER,
        r.custom("harvest", ALICE, &[], &[("player", first.players[ALICE])]),
        2001,
    );
    let payouts = [first, second].map(|garden| {
        r.g = garden;
        let before = r.balance(ALICE);
        r.send(Er, KEEPER, r.call("harvest", ALICE, &[]));
        r.balance(ALICE) - before
    });
    assert_ne!(payouts[0], payouts[1]);
    r.send(Er, ALICE, r.call("exit", ALICE, &[]));
    r.refuses(
        Base,
        ADMIN,
        r.custom(
            "withdraw",
            ALICE,
            &DEW.to_le_bytes(),
            &[("destination", first.vault)],
        ),
        2014,
    );
    assert_eq!(r.tokens(second.vault), r.tokens(first.vault));
}

#[test]
fn domain_errors_do_not_drop_a_scheduled_tick() {
    let mut r = Run::new();
    r.tick(1, 50_000);
    // Force the domain's checked sample counter to overflow on this tick.
    r.set_field(r.g.market, "state.meter.samples", &u64::MAX.to_le_bytes());
    r.tick(1, 50_100);
    assert_eq!(r.field("last_tick_slot"), r.clock.slot);
    assert_eq!(r.field("state.meter.samples"), u64::MAX);
    assert_eq!(r.field("state.meter.prev_price"), 50_000);
    assert!(r
        .logs
        .iter()
        .any(|log| log.contains("Tick rejected by domain: 1")));
}

#[test]
fn minimum_initial_treasury() {
    let mut r = Run::empty();
    let mut init = r.init();
    init.data[8..16].copy_from_slice(&(100_000 * DEW - 1).to_le_bytes());
    r.refuses(Base, ADMIN, init.clone(), 6038);
    assert!(r.vm.get_account(&r.g.market).is_none());
    init.data[8..16].copy_from_slice(&(100_000 * DEW).to_le_bytes());
    budget("initialize", r.send(Base, ADMIN, init));
    assert_eq!(r.tokens(r.g.vault), 100_000 * DEW);
}

#[test]
fn opening_rechecks_publication_and_stale_ticks_lock_trading() {
    let mut r = Run::new();
    r.warm();
    r.join(ALICE);
    r.advance(10, 1);
    r.publish(50_000, 5, ORACLE);
    r.trigger(0);
    r.advance(0, 1);
    r.refuses(Er, ALICE, r.call("buy", ALICE, &order(0, DEW, 0)), 6011);
    r.tick(1, 50_000);
    r.buy(ALICE, 0);
    r.tick(89, 50_001);
    r.tick(1, 0);
    r.advance(0, -1);
    r.refuses(Er, ALICE, r.call("buy", ALICE, &order(0, DEW, 0)), 6014);
}

#[test]
fn replay_full_exit_reentry_coverage_void_and_auto_harvest() {
    let mut r = Run::new();
    r.warm();
    r.join(ALICE);
    r.join(BOB);
    // A changed price after a gap must enter history before the opening buy.
    r.advance(0, 3);
    r.refuses(Er, ALICE, r.call("buy", ALICE, &order(0, DEW, 0)), 6011);
    r.tick(0, 50_500);
    for who in [ALICE, BOB] {
        r.buy(who, 0);
        let account = r.vm.ephemeral().get_account(&r.g.players[who]).unwrap();
        let shares = View("Player", &account.data[8..]).n("state.storm");
        budget(
            "full sale",
            r.send(Er, who, r.call("sell", who, &order(0, shares, 1))),
        );
    }
    r.buy(ALICE, 1);
    r.tick(1, 50_002);
    r.advance(0, 119);
    r.bell();
    assert_void(&r, 1);
    r.tick(1, 50_000);
    r.buy(ALICE, 0);
    r.cover();
    r.bell();
    r.callbacks(1);
    r.send(Er, KEEPER, r.call("harvest", ALICE, &[]));
    support::replay::verify(&r.logs);
}

#[test]
fn replay_deadline_in_live_and_drawing() {
    for mode in 0..3 {
        let mut r = Run::new();
        r.warm();
        r.join(ALICE);
        r.buy(ALICE, 0);
        r.cover();
        if mode == 0 {
            // Force the entire request transaction to roll back after the VRF
            // invocation. No request or retry clock should be committed.
            let live = r.market();
            let tx = [
                r.call("ring_bell", KEEPER, &[]),
                r.call("void_season", KEEPER, &[]),
            ];
            assert_eq!(
                r.transact(Er, KEEPER, &tx),
                Err(Failed(1, InstructionError::Custom(6028)))
            );
            assert_eq!(r.market(), live);
        }
        if mode == 2 {
            r.bell();
        }
        r.advance(0, 600);
        match mode {
            0 => budget(
                "void live",
                r.send(Er, KEEPER, r.call("void_season", KEEPER, &[])),
            ),
            1 => r.bell(),
            _ => r.callbacks(1),
        }
        assert_void(&r, 1);
        r.send(Er, KEEPER, r.call("harvest", ALICE, &[]));
        support::replay::verify(&r.logs);
    }
}

#[test]
fn replay_large_raw_prices() {
    let mut r = Run::new();
    r.warm();
    r.join(ALICE);
    r.tick(1, i64::MAX / 2);
    r.buy(ALICE, 0);
    for i in 0..100 {
        r.tick(1, i64::MAX - i * 100_000_000_000);
    }
    r.advance(0, 20);
    r.bell();
    r.callbacks(1);
    r.send(Er, KEEPER, r.call("harvest", ALICE, &[]));
    support::replay::verify(&r.logs);
}
