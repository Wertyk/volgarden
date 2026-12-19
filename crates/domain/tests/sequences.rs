use proptest::{
    prelude::*,
    test_runner::{Config as RunnerConfig, RngSeed, TestRunner},
};
use std::cell::Cell;
use volgarden_domain::*;

const PLAYERS: usize = 4;
const BANK: u64 = 1_000_000 * SHARE;

#[derive(Default, Clone, Copy)]
struct Coverage {
    settled: bool,
    voided: bool,
    timeout: bool,
    last_second: bool,
    inside_buy: bool,
}

#[derive(Default, Clone, Copy)]
struct Claims {
    initial: u64,
    paid: u64,
}

struct Game {
    market: MarketState,
    players: [PlayerState; PLAYERS],
    claims: [Claims; RESULT_SLOTS],
    reached: Coverage,
}

fn product(m: &MarketState) -> u128 {
    u128::from(m.storm_reserve) * u128::from(m.calm_reserve)
}

fn side(calm: bool) -> Side {
    if calm {
        Side::Calm
    } else {
        Side::Storm
    }
}

impl Game {
    fn new(config: Config) -> Self {
        Self {
            market: MarketState::with_config(BANK, config),
            players: [PlayerState::new(GRANT); PLAYERS],
            claims: [Claims::default(); RESULT_SLOTS],
            reached: Coverage::default(),
        }
    }

    fn check(&self) {
        let m = &self.market;
        let balances: u128 = self.players.iter().map(|p| u128::from(p.balance)).sum();
        let escrows: u128 = m.results.iter().map(|r| u128::from(r.escrow)).sum();
        assert_eq!(
            balances + escrows + u128::from(m.treasury) + u128::from(m.collateral),
            u128::from(BANK) + PLAYERS as u128 * u128::from(GRANT)
        );

        let mut positions = 0;
        let mut storm = m.storm_reserve;
        let mut calm = m.calm_reserve;
        let mut count = [0; RESULT_SLOTS];
        let mut remaining = [0u64; RESULT_SLOTS];
        for p in &self.players {
            if !p.has_position() {
                assert_eq!(i128::from(p.pnl), i128::from(p.balance) - i128::from(GRANT));
            } else if p.season_id == m.season_id && m.phase().unwrap() != Phase::Idle {
                positions += 1;
                storm += p.storm;
                calm += p.calm;
            } else {
                let index = p.season_id as usize % RESULT_SLOTS;
                let r = m.results[index];
                assert_eq!(r.season_id, p.season_id);
                count[index] += 1;
                remaining[index] += payout(p.storm, p.calm, r.storm_ppm).unwrap();
            }
        }
        assert_eq!(positions, m.open_positions);
        assert_eq!(storm, m.collateral);
        assert_eq!(calm, m.collateral);
        for (index, r) in m.results.iter().enumerate() {
            if r.season_id == 0 {
                continue;
            }
            let claims = self.claims[index];
            assert_eq!(r.open_positions, count[index]);
            assert!(remaining[index] <= r.escrow);
            assert!(claims.paid + remaining[index] <= claims.initial);
            if count[index] == 0 {
                assert_eq!(r.escrow, 0);
            } else {
                assert_eq!(r.escrow + claims.paid, claims.initial);
            }
        }
    }

    fn tick(&mut self, now: i64, price: i64) {
        self.market.record_tick(now, price).unwrap();
        self.check();
    }

    fn harvest(&mut self, who: usize) {
        let player = &mut self.players[who];
        let index = player.season_id as usize % RESULT_SLOTS;
        let before = (self.market, *player);
        match self.market.harvest(player) {
            Ok(paid) => self.claims[index].paid += paid,
            Err(_) => assert_eq!((self.market, *player), before),
        }
        self.check();
    }

    fn buy(&mut self, who: usize, now: i64, side: Side, amount: u64) {
        let p = &mut self.players[who];
        let before = (self.market, *p);
        let quote = self.market.quote_buy(p, now, side, amount);
        let result = self.market.buy(p, now, side, amount, 0);
        assert_eq!(quote, result);
        if let Ok(q) = result {
            if let Some(paid) = q.harvested {
                self.claims[before.1.season_id as usize % RESULT_SLOTS].paid += paid;
                self.reached.inside_buy = true;
            }
            let old = if self.market.season_id == before.0.season_id {
                product(&before.0)
            } else {
                u128::from(self.market.collateral - (amount - q.fee)).pow(2)
            };
            assert!(product(&self.market) >= old);
            // Probe a round trip at the actual asymmetric reserves without
            // changing the sequence. A tiny resale may fail MIN_TRADE.
            let (mut probe, mut seller) = (self.market, *p);
            match probe.sell(&mut seller, now, side, q.out, 0) {
                Ok(back) => {
                    assert!(back.out <= amount);
                    assert!(product(&probe) >= product(&self.market));
                }
                Err(error) => assert_eq!(error, MarketError::TradeTooSmall),
            }
        } else {
            assert_eq!((self.market, *p), before);
        }
        self.check();
    }

    fn sell(&mut self, who: usize, now: i64, side: Side, divisor: u64) {
        let p = &mut self.players[who];
        let shares = match side {
            Side::Storm => p.storm,
            Side::Calm => p.calm,
        } / divisor;
        let before = (self.market, *p);
        let quote = self.market.quote_sell(p, now, side, shares);
        let result = self.market.sell(p, now, side, shares, 0);
        assert_eq!(quote, result);
        if result.is_ok() {
            self.reached.last_second |= now - self.market.opened_at == 89;
            assert!(product(&self.market) >= product(&before.0));
        } else {
            assert_eq!((self.market, *p), before);
        }
        self.check();
    }

    fn settled(&mut self) {
        let index = self.market.season_id as usize % RESULT_SLOTS;
        let r = self.market.results[index];
        assert_eq!(self.market.phase(), Ok(Phase::Idle));
        assert_eq!(r.season_id, self.market.season_id);
        self.claims[index] = Claims {
            initial: r.escrow,
            paid: 0,
        };
        self.reached.voided |= r.is_void().unwrap();
        self.reached.settled |= !r.is_void().unwrap();
        self.check();
    }
}

#[derive(Debug)]
struct Season {
    path: u8,
    first: usize,
    calm: bool,
    idle: i64,
    random: u64,
    actions: Vec<(i64, u8, usize, bool, u64)>,
}

fn season() -> impl Strategy<Value = Season> {
    let action = (
        0i64..120,
        0u8..12,
        0..PLAYERS,
        any::<bool>(),
        0u64..50 * SHARE,
    );
    (
        0u8..4,
        0..PLAYERS,
        any::<bool>(),
        0i64..1500,
        any::<u64>(),
        prop::collection::vec(action, 12..60),
    )
        .prop_map(|(path, first, calm, idle, random, mut actions)| {
            actions.sort_by_key(|a| a.0);
            Season {
                path,
                first,
                calm,
                idle,
                random,
                actions,
            }
        })
}

fn simulate(seasons: Vec<Season>, config: Config) -> Coverage {
    let mut game = Game::new(config);
    for t in -i64::from(WARMUP_SECONDS)..=0 {
        game.tick(t, 100_000_000);
    }
    let mut now = 0;
    for s in seasons {
        now += s.idle;
        game.tick(now, 100_000_000);
        game.buy(s.first, now, side(s.calm), 5 * SHARE);
        assert_eq!(game.market.phase(), Ok(Phase::Live));
        let mut actions = s.actions.into_iter().peekable();
        // Sparse paths skip at least 30 seconds. Other paths deliberately
        // supply enough ticks to exercise drawing, retries and callbacks.
        for second in 0..120 {
            let time = now + second;
            let bits = s.random.rotate_left(second as u32);
            if s.path != 2 || second < 50 {
                game.tick(time, 100_000_000 + (bits % 10_000) as i64);
            }
            while let Some((_, op, who, calm, amount)) = actions.next_if(|a| a.0 == second) {
                match op {
                    0..=3 => game.buy(who, time, side(calm), amount),
                    4..=6 => game.sell(who, time, side(calm), 1 + amount % 3),
                    7 => game.harvest(who),
                    8 => game.tick(time, 0),
                    9 if s.path != 2 => game.tick(time, 100_000_000 + amount as i64),
                    10 => {
                        assert!(game.market.request_bell(time).is_err());
                        game.check();
                    }
                    _ => {
                        assert!(game.market.void_expired(time).is_err());
                        game.check();
                    }
                }
            }
            if second == 89 && s.random & 1 == 1 {
                game.sell(s.first, time, side(s.calm), 2);
            }
        }
        now += 120 + (s.random % 12) as i64;
        match game.market.request_bell(now).unwrap() {
            BellAction::Voided => assert_eq!(s.path, 2),
            BellAction::RequestRandomness => {
                game.check();
                if s.random & 2 != 0 {
                    game.market.request_bell(now + 15).unwrap();
                    game.check();
                }
                if s.path == 3 {
                    now += 600;
                    game.market.void_expired(now).unwrap();
                    game.reached.timeout = true;
                } else {
                    let mut seed = [0; 32];
                    seed[..8].copy_from_slice(&s.random.to_le_bytes());
                    game.market
                        .ring(game.market.season_id, seed, now + 15)
                        .unwrap();
                    now += 15;
                }
            }
        }
        game.settled();
        if s.random & 4 != 0 {
            game.harvest(s.first);
        }
    }
    for i in 0..PLAYERS {
        game.harvest(i);
    }
    assert!(game
        .market
        .results
        .iter()
        .all(|r| r.escrow == 0 && r.open_positions == 0));
    game.reached
}

#[test]
fn multiplayer_sequences() {
    let mut runner = TestRunner::new(RunnerConfig {
        cases: 256,
        failure_persistence: None,
        rng_seed: RngSeed::Fixed(0x564f_4c47_4152_444e),
        ..RunnerConfig::default()
    });
    let counts = Cell::new([0u32; 6]);
    let input = (
        prop::collection::vec(season(), 3..7),
        1u32..=1800,
        0u32..=50_000,
        1u64..=2 * PPM,
        100u64..=5000,
    );
    runner
        .run(&input, |(seasons, window, fee, multiplier, seed)| {
            let c = simulate(
                seasons,
                Config::new(window, multiplier, fee, seed * SHARE).unwrap(),
            );
            let mut runs = counts.get();
            for (count, hit) in runs.iter_mut().zip([
                true,
                c.settled,
                c.voided,
                c.timeout,
                c.last_second,
                c.inside_buy,
            ]) {
                *count += u32::from(hit);
            }
            counts.set(runs);
            Ok(())
        })
        .unwrap();
    let [total, settled, voided, timeout, late, auto] = counts.get();
    println!("runs={total} settled={settled} void={voided} timeout={timeout} sell_at_89={late} harvest_in_buy={auto}");
    assert!(counts.get().iter().all(|&count| count >= 64));
}

fn warm_market() -> MarketState {
    let mut m = MarketState::new(BANK);
    for t in -i64::from(WARMUP_SECONDS)..=0 {
        m.record_tick(t, 100).unwrap();
    }
    m
}

fn play_season(m: &mut MarketState, player: &mut PlayerState, id: u64) {
    let now = m.last_at;
    m.buy(player, now, Side::Calm, SHARE, 0).unwrap();
    assert_eq!(m.season_id, id);
    for second in 0..100 {
        m.record_tick(now + second, 100).unwrap();
    }
    assert_eq!(m.request_bell(now + 120), Ok(BellAction::RequestRandomness));
    let r = m.ring(id, [0; 32], now + 120).unwrap();
    assert_eq!(r.open_positions, 1);
    assert_eq!(r.escrow, player.calm);
    assert_eq!(m.results[id as usize % RESULT_SLOTS], r);
    m.record_tick(now + 120, 100).unwrap();
}

#[test]
fn abandoned_position_blocks_only_at_overwrite_until_a_keeper_harvests() {
    let mut m = warm_market();
    let mut absent = PlayerState::new(GRANT);
    let mut regular = PlayerState::new(GRANT);
    play_season(&mut m, &mut absent, 1);
    let first = m.results[1];
    for id in 2..=70 {
        if id == 33 {
            let before = (m, regular);
            // Harvesting season 32 inside buy cannot free season 1's slot.
            assert_eq!(
                m.quote_buy(&regular, m.last_at, Side::Calm, SHARE),
                Err(MarketError::SlotOccupied)
            );
            assert_eq!(
                m.buy(&mut regular, m.last_at, Side::Calm, SHARE, 0),
                Err(MarketError::SlotOccupied)
            );
            assert_eq!((m, regular), before);
            let balance = absent.balance;
            assert_eq!(m.harvest(&mut absent), Ok(first.escrow));
            assert_eq!(absent.balance, balance + first.escrow);
            assert_eq!((m.results[1].escrow, m.results[1].open_positions), (0, 0));
        }
        play_season(&mut m, &mut regular, id);
        if id < 33 {
            assert_eq!(m.results[1], first);
        }
    }
    m.harvest(&mut regular).unwrap();
    assert_eq!(
        m.treasury + absent.balance + regular.balance,
        BANK + 2 * GRANT
    );
}

#[test]
fn harvesting_just_before_reuse_keeps_all_slots_available() {
    let mut m = warm_market();
    let mut players = [PlayerState::new(GRANT); RESULT_SLOTS];
    for id in 1..=70 {
        let index = id as usize % RESULT_SLOTS;
        let p = &mut players[index];
        if id > RESULT_SLOTS as u64 {
            assert_eq!(p.season_id, id - RESULT_SLOTS as u64);
            assert_eq!(m.results[index].season_id, p.season_id);
            let due = m.results[index].escrow;
            assert_eq!(m.harvest(p), Ok(due));
        }
        play_season(&mut m, p, id);
    }
    for p in &mut players {
        m.harvest(p).unwrap();
    }
    assert!(m
        .results
        .iter()
        .all(|r| r.open_positions == 0 && r.escrow == 0));
    let total = players.iter().map(|p| p.balance).sum::<u64>();
    assert_eq!(m.treasury + total, BANK + GRANT * RESULT_SLOTS as u64);
}
