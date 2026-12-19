use super::*;
use bytemuck::Zeroable;
use MarketError::*;
use Side::*;

const BANK: u64 = 10 * SEED_MIN;

fn fresh() -> (MarketState, PlayerState) {
    let mut m = MarketState::new(BANK);
    for t in -i64::from(WARMUP_SECONDS)..=0 {
        m.record_tick(t, 100).unwrap();
    }
    (m, PlayerState::new(GRANT))
}

#[test]
fn init_requires_a_zero_account_and_valid_config() {
    let mut m = MarketState::zeroed();
    assert_eq!(m.init(BANK, Config::zeroed()), Err(InvalidRateWindow));
    assert_eq!(m, MarketState::zeroed());
    let config = Config::new(1, 2 * PPM, 0, SEED_MIN).unwrap();
    assert_eq!(
        m.init(MIN_INITIAL_TREASURY - 1, config),
        Err(TreasuryTooSmall)
    );
    assert_eq!(m, MarketState::zeroed());
    m.init(MIN_INITIAL_TREASURY, config).unwrap();
    assert_eq!(m, MarketState::with_config(MIN_INITIAL_TREASURY, config));
    let before = m;
    assert_eq!(m.init(BANK, Config::default()), Err(AlreadyInitialized));
    assert_eq!(m, before);
    let mut dirty = MarketState::zeroed();
    dirty.results[RESULT_SLOTS - 1].escrow = 1;
    assert_eq!(dirty.init(BANK, config), Err(AlreadyInitialized));
    let mut m = MarketState::zeroed();
    m.init(MIN_INITIAL_TREASURY, config).unwrap();
    assert_eq!(m.treasury, MIN_INITIAL_TREASURY);
    assert_eq!(m.config, config);
}

#[test]
fn only_complete_measured_seconds_warm_the_market_even_with_a_short_window() {
    assert_eq!(WARMUP_SECONDS, 300);
    for window in [1, 2, RATE_WINDOW, 1800] {
        let config = Config::new(window, 1_500_000, 0, SEED_MIN).unwrap();
        let mut m = MarketState::with_config(BANK, config);
        let mut p = PlayerState::new(GRANT);
        for t in 0..300 {
            m.record_tick(t, 100).unwrap();
            m.record_tick(t, 101).unwrap();
        }
        assert_eq!(m.meter.measured_seconds, 299);
        assert_eq!(m.meter.n, window.min(299));
        m.record_tick(299, 0).unwrap();
        let before = (m, p);
        assert_eq!(m.quote_buy(&p, 299, Storm, SHARE), Err(WarmingUp));
        assert_eq!(m.buy(&mut p, 299, Storm, SHARE, 0), Err(WarmingUp));
        assert_eq!((m, p), before);
        m.record_tick(300, 101).unwrap();
        assert_eq!(m.meter.measured_seconds, 300);
        assert_eq!(m.meter.n, window.min(300));
        let quote = m.quote_buy(&p, 300, Storm, SHARE).unwrap();
        assert_eq!(m.buy(&mut p, 300, Storm, SHARE, 0), Ok(quote));
        assert_eq!(m.k, m.meter.rate * 3 / 2);
        assert!(m.k > STRIKE_MIN);
    }
}

#[test]
fn missing_seconds_update_the_mean_without_completing_warmup() {
    let mut m = MarketState::new(BANK);
    m.record_tick(0, 100).unwrap();
    m.record_tick(3600, 101).unwrap();
    assert_eq!((m.meter.measured_seconds, m.meter.n), (1, RATE_WINDOW));
    assert_eq!(m.meter.second_sum, 100_000_000_000_000 / 3600);
    assert_eq!(
        m.quote_buy(&PlayerState::new(GRANT), 3600, Calm, SHARE),
        Err(WarmingUp)
    );
}

fn open() -> (MarketState, PlayerState) {
    let (mut m, mut p) = fresh();
    m.buy(&mut p, 0, Storm, 1_000_001, 0).unwrap();
    (m, p)
}

#[test]
fn config_and_wire_values_are_checked() {
    assert_eq!(
        Config::new(600, PPM, 10_000, 5_000 * SHARE).unwrap(),
        Config::default()
    );
    assert_eq!(Config::new(0, PPM, 0, SEED_MIN), Err(InvalidRateWindow));
    assert!(Config::new(1, PPM, 0, SEED_MIN).is_ok());
    assert!(Config::new(1800, PPM, 0, SEED_MIN).is_ok());
    assert_eq!(Config::new(1801, PPM, 0, SEED_MIN), Err(InvalidRateWindow));
    assert_eq!(Config::new(1, 0, 0, SEED_MIN), Err(InvalidStrikeMultiplier));
    assert_eq!(Config::new(1, PPM, PPM as u32, SEED_MIN), Err(InvalidFee));
    assert_eq!(Config::new(1, PPM, 0, SEED_MIN - 1), Err(InvalidSeedMax));
    assert_eq!(Side::try_from(0), Ok(Storm));
    assert_eq!(Side::try_from(1), Ok(Calm));
    assert_eq!(Side::try_from(2), Err(InvalidSide));
    let (mut m, _) = fresh();
    m.phase = 3;
    assert_eq!(m.phase(), Err(InvalidPhase));
    m.results[0].void = 2;
    assert_eq!(m.results[0].is_void(), Err(InvalidVoidFlag));
}

#[test]
fn capped_returns_gap_decay_and_stale_samples() {
    let config = Config::new(2, 1_500_000, 0, SEED_MIN).unwrap();
    let mut m = MarketState::with_config(BANK, config);
    let mut p = PlayerState::new(GRANT);
    assert_eq!(m.buy(&mut p, 0, Storm, SHARE, 0), Err(NoPrice));
    m.record_tick(0, 100).unwrap();
    assert_eq!(m.meter.second_sum, 0);
    m.record_tick(0, 101).unwrap();
    m.record_tick(0, 50).unwrap();
    // (1e9/100)^2 + (2e7)^2 = 5e14. The fall is capped.
    assert_eq!(m.meter.second_sum, 500_000_000_000_000);
    m.record_tick(1, 50).unwrap();
    // The first complete second has weight one.
    assert_eq!(m.meter.rate, 500_000_000_000_000);
    m.record_tick(10, 50).unwrap();
    // Close second 1, then decay at most two missing seconds: 5e14 / 8.
    assert_eq!(m.meter.rate, 62_500_000_000_000);
    let mut expected = m;
    expected.meter.stale_ticks = 3;
    expected.last_at = 12;
    m.record_stale_tick(10).unwrap();
    m.record_tick(11, 0).unwrap();
    m.record_tick(12, -1).unwrap();
    assert_eq!(m, expected);
    assert_eq!((m.meter.samples, m.meter.price_changes), (5, 2));
    assert_eq!(m.buy(&mut p, 16, Calm, SHARE, 0), Err(StalePrice));
}

#[test]
fn an_hour_of_variance_is_spread_over_the_hour() {
    let mut m = MarketState::new(BANK);
    // Alternating prices give r = +100000 or -99990. An hour's
    // typical move is sqrt(3600) * 100000 = 6000000 (0.6%).
    m.record_tick(0, 1_000_100).unwrap();
    for t in 0..=600 {
        m.record_tick(t, 1_000_000 + (t % 2) * 100).unwrap();
    }
    let before = m.meter.rate;
    assert!((9_998_000_100..=10_000_000_000).contains(&before));
    m.record_tick(4200, 1_006_000).unwrap();
    assert_eq!(m.meter.second_sum, 10_000_000_000);
    assert!(m.meter.rate.abs_diff(before) <= before / 100);
    m.record_tick(4201, 1_006_000).unwrap();
    assert!(m.meter.rate.abs_diff(before) <= before / 100);
}

#[test]
fn gap_smoothing_keeps_the_whole_return_in_the_season() {
    let (mut m, _) = open();
    // 1% in two seconds: x = 10^14. One missed step with x/2 at n=302.
    m.record_tick(2, 101).unwrap();
    assert_eq!(m.meter.rate, 50_000_000_000_000 / 302);
    assert_eq!(m.meter.second_sum, 50_000_000_000_000);
    assert_eq!(m.sum_sq, 100_000_000_000_000);
    assert_eq!(m.checkpoints[2].sum_sq, m.sum_sq);
    assert_eq!(m.covered_seconds, 1);
}

#[test]
fn strike_bounds_and_seed_cap() {
    for (rate, k) in [(0, STRIKE_MIN), (u64::MAX, STRIKE_MAX)] {
        let (mut m, mut p) = fresh();
        m.treasury = 20 * SEED_MAX;
        m.meter.rate = rate;
        m.buy(&mut p, 5, Storm, SHARE, 0).unwrap();
        assert_eq!(m.k, k);
        // min(5000, 100000/10) DEW + 0.99 DEW
        assert_eq!(m.collateral, SEED_MAX + 990_000);
    }
    let (mut m, mut p) = fresh();
    m.treasury -= 1;
    assert_eq!(m.buy(&mut p, 0, Storm, SHARE, 0), Err(SeedTooSmall));
}

#[test]
fn season_samples_do_not_include_idle_or_late_ticks() {
    let (mut m, _) = open();
    assert_eq!(m.covered_seconds, 0);
    m.record_tick(0, 101).unwrap();
    m.record_tick(0, 101).unwrap();
    m.record_tick(3, 202).unwrap();
    assert_eq!(m.covered_seconds, 2);
    // Opening price = 100. (1e9 / 100)^2 = 1e14, then 0, then 4e14.
    for c in &m.checkpoints[..3] {
        assert_eq!((c.price, c.sum_sq), (101, 100_000_000_000_000));
    }
    m.record_tick(120, 1).unwrap();
    for c in &m.checkpoints[3..] {
        assert_eq!((c.price, c.sum_sq), (202, 500_000_000_000_000));
    }
    assert_eq!(m.covered_seconds, 2);
    assert_eq!(m.meter.prev_price, 1);
    assert_eq!(m.request_bell(120).unwrap(), BellAction::Voided);
}

#[test]
fn leading_gaps_use_the_opening_price_even_if_the_whole_season_was_missed() {
    for first in [4, 2000] {
        let (mut m, _) = open();
        m.record_tick(first, 200).unwrap();
        for c in &m.checkpoints[..first.min(120) as usize] {
            assert_eq!((c.price, c.sum_sq), (100, 0));
        }
        assert_eq!(m.covered_seconds, u8::from(first == 4));
    }
}

#[test]
fn buy_and_sell_round_in_favor_of_either_pool_side() {
    for side in [Storm, Calm] {
        let (mut m, mut p) = fresh();
        let before = (m, p);
        let q = m.quote_buy(&p, 0, side, 1_000_001).unwrap();
        // Fee = ceil(1_000_001/100), n = 990_000.
        // ceil(10^16/100_990_000) = 99_019_705. Out = 100_990_000 - 99_019_705.
        assert_eq!((q.fee, q.out), (10_001, 1_970_295));
        assert_eq!(m.buy(&mut p, 0, side, 1_000_001, q.out + 1), Err(Slippage));
        assert_eq!((m, p), before);
        assert_eq!(m.buy(&mut p, 0, side, 1_000_001, q.out).unwrap(), q);
        let q = m.quote_sell(&p, 89, side, SHARE).unwrap();
        // ceil(sqrt(970295^2 + 4*99019705*100990000)) = 200002354.
        // c = floor((201009705-200002354)/2) = 503675. Fee = ceil(c/100).
        assert_eq!((q.fee, q.out), (5037, 498638));
        assert_eq!(m.sell(&mut p, 89, side, SHARE, q.out + 1), Err(Slippage));
        assert_eq!(m.sell(&mut p, 89, side, SHARE, q.out).unwrap(), q);
        assert_eq!(m.collateral, 100_486_325);
        assert_eq!(m.sell(&mut p, 90, side, SHARE, 0), Err(TradingClosed));
        assert_eq!(m.buy(&mut p, 90, side, SHARE, 0), Err(TradingClosed));
    }
}

#[test]
fn full_exit_and_reentry_count_one_player_once() {
    let (mut m, mut p) = open();
    let shares = p.storm;
    let q = m.sell(&mut p, 1, Storm, shares, 0).unwrap();
    // c = 989999, fee = 9900. Closed PnL = 980099 - 1000001.
    assert_eq!(q.out, 980099);
    assert_eq!(
        (m.open_positions, p.pnl, p.best_season),
        (0, -19902, -19902)
    );
    m.buy(&mut p, 2, Storm, SHARE, 0).unwrap();
    m.buy(&mut p, 2, Calm, SHARE, 0).unwrap();
    assert_eq!(m.open_positions, 1);
    let shares = p.storm;
    m.sell(&mut p, 3, Storm, shares, 0).unwrap();
    assert_eq!(m.open_positions, 1);
    m.request_bell(120).unwrap();
    m.harvest(&mut p).unwrap();
    assert_eq!(p.seasons_played, 1);
    assert_eq!(p.pnl, p.balance as i64 - GRANT as i64);
    assert_eq!(p.pnl, p.best_season);
}

#[test]
fn empty_season_returns_all_collateral() {
    let (mut m, mut p) = open();
    let shares = p.storm;
    m.sell(&mut p, 1, Storm, shares, 0).unwrap();
    m.request_bell(120).unwrap();
    assert_eq!((m.results[1].escrow, m.collateral), (0, 0));
    assert_eq!(m.treasury + p.balance, BANK + GRANT);
    assert_eq!(m.harvest(&mut p), Err(NoPosition));
}

#[test]
fn void_dust_and_double_harvest() {
    let (mut m, mut p) = open();
    assert_eq!(m.request_bell(119), Err(BellTooEarly));
    assert_eq!(m.request_bell(120), Ok(BellAction::Voided));
    assert!(m.results[1].is_void().unwrap());
    // Pool = floor((99019705+100990000)/2) = 100004852.
    // Escrow = 100990000 - pool, payout = floor(1970295 / 2).
    assert_eq!(m.results[1].escrow, 985148);
    let treasury = m.treasury;
    assert_eq!(m.harvest(&mut p), Ok(985147));
    assert_eq!(m.treasury, treasury + 1);
    assert_eq!(m.results[1].escrow, 0);
    let before = (m, p);
    assert_eq!(m.harvest(&mut p), Err(NoPosition));
    assert_eq!((m, p), before);
}

fn drawing() -> (MarketState, PlayerState) {
    let (mut m, p) = open();
    for t in 0..100 {
        m.record_tick(t, 100).unwrap();
    }
    assert_eq!(m.request_bell(120), Ok(BellAction::RequestRandomness));
    assert_eq!(m.phase(), Ok(Phase::Drawing));
    (m, p)
}

#[test]
fn bell_tail_retry_first_callback_and_timeout() {
    let (mut m, mut p) = drawing();
    assert_eq!(m.request_bell(134), Err(RetryTooEarly));
    m.request_bell(135).unwrap();
    assert_eq!(m.ring(0, [0; 32], 135), Err(WrongSeason));
    let mut seed = [0; 32];
    seed[..8].copy_from_slice(&299u64.to_le_bytes());
    // 90 + 299 % 30 = 119. Last covered second = 99. v = 0/120.
    let r = m.ring(1, seed, 136).unwrap();
    assert_eq!((r.bell, r.v, r.storm_ppm), (119, 0, 0));
    assert_eq!(m.checkpoints[119].price, 100);
    assert_eq!(m.ring(1, seed, 136), Err(NotDrawing));
    assert_eq!(m.harvest(&mut p), Ok(0));
    let (mut m, _) = drawing();
    m.request_bell(719).unwrap();
    assert_eq!(m.void_expired(719), Err(BellNotExpired));
    assert_eq!(m.request_bell(720), Ok(BellAction::Voided));
    assert!(m.results[1].is_void().unwrap());
}

fn check_clock<T: core::fmt::Debug + Eq>(
    market: MarketState,
    player: PlayerState,
    operation: impl Fn(&mut MarketState, &mut PlayerState, i64) -> MarketResult<T>,
) {
    let run = |now| {
        let (mut m, mut p) = (market, player);
        let result = operation(&mut m, &mut p, now);
        (result, m, p)
    };
    let expected = run(market.last_at);
    for seconds in [1, 3600] {
        assert_eq!(run(market.last_at - seconds), expected);
    }
}

#[test]
fn every_timed_entry_point_clamps_backwards_time() {
    let (mut m, mut p) = fresh();
    check_clock(m, p, |m, p, t| m.quote_buy(p, t, Storm, SHARE));
    check_clock(m, p, |m, p, t| m.buy(p, t, Storm, SHARE, 0));
    m.buy(&mut p, 5, Storm, SHARE, 0).unwrap();
    check_clock(m, p, |m, _, t| m.record_tick(t, 101));
    m.record_tick(-3600, 101).unwrap();
    assert_eq!((m.opened_at, m.last_at, m.meter.last_tick_at), (5, 5, 5));
    assert_eq!(m.checkpoints[0].price, 101);
    for second in [89, 90] {
        m.record_tick(m.opened_at + second, 100).unwrap();
        check_clock(m, p, |m, p, t| m.quote_buy(p, t, Calm, SHARE));
        check_clock(m, p, |m, p, t| m.buy(p, t, Calm, SHARE, 0));
        check_clock(m, p, |m, p, t| m.quote_sell(p, t, Storm, SHARE));
        check_clock(m, p, |m, p, t| m.sell(p, t, Storm, SHARE, 0));
    }
    m.record_tick(125, 101).unwrap();
    check_clock(m, p, |m, _, t| m.request_bell(t));
    let (mut m, p) = drawing();
    m.record_tick(135, 101).unwrap();
    check_clock(m, p, |m, _, t| m.request_bell(t));
    m.record_tick(720, 101).unwrap();
    check_clock(m, p, |m, _, t| m.void_expired(t));
    check_clock(m, p, |m, _, t| m.ring(1, [0; 32], t));
}

#[test]
fn slot_reuse_can_harvest_the_blocking_position_atomically() {
    let (mut m, mut p) = open();
    m.request_bell(120).unwrap();
    let mut other = PlayerState::new(GRANT);
    m.treasury += 100 * SHARE;
    for i in 1..32 {
        m.record_tick(i * 120, 100).unwrap();
        m.buy(&mut other, i * 120, Calm, SHARE, 0).unwrap();
        m.request_bell((i + 1) * 120).unwrap();
        m.harvest(&mut other).unwrap();
    }
    m.record_tick(3840, 100).unwrap();
    assert_eq!(m.buy(&mut other, 3840, Storm, SHARE, 0), Err(SlotOccupied));
    let before = (m, p);
    assert_eq!(m.buy(&mut p, 3840, Storm, SHARE, u64::MAX), Err(Slippage));
    assert_eq!((m, p), before);
    let q = m.buy(&mut p, 3840, Storm, SHARE, 0).unwrap();
    assert_eq!(q.harvested, Some(985147));
    assert_eq!((m.season_id, m.results[1].open_positions), (33, 0));
}

#[test]
fn square_payoff_and_combined_rounding() {
    // v = 2K => 4/(4+1) and v = K/3 => 1/(1+9)
    assert_eq!(payout_ppm(2_000_000, 1_000_000), Ok((800_000, 200_000)));
    assert_eq!(payout_ppm(1, 3), Ok((100_000, 900_000)));
    assert_eq!(payout_ppm(u64::MAX, u64::MAX), Ok((500_000, 500_000)));
    // Two half units must add to one before division.
    assert_eq!(payout(1, 1, 500_000), Ok(1));
}

#[test]
fn high_discriminant_and_large_payoff_keep_the_same_rounding() {
    let x = u64::MAX;
    // At the original product only zero is valid, even with a full-width bound.
    assert_eq!(math::redeem(x, x, u128::from(x).pow(2)), Ok(0));
    // At c = 1, (MAX-1)^2 >= MAX*(MAX-2). At c = 2 it falls below k.
    assert_eq!(math::redeem(x, x, u128::from(x) * u128::from(x - 2)), Ok(1));
    // D = 25a^2 exceeds u128. At c=a the reserves multiply to 6a^2.
    // Raising the original reserve by one adds 4a to the required product.
    // At c=a-1 the product rises by 5a+1, so a-1 is now the largest sale.
    let a = 4_000_000_000_000_000_000u64;
    let product = 6 * u128::from(a).pow(2);
    assert_eq!(math::redeem(3 * a, 4 * a, product), Ok(a));
    assert_eq!(
        math::redeem(3 * a, 4 * a, product + u128::from(4 * a)),
        Ok(a - 1)
    );
    // (2a)^2 / ((2a)^2 + a^2) = 4/5 even when scaling v² overflows u128.
    let a = x / 2;
    assert_eq!(payout_ppm(2 * a, a), Ok((800_000, 200_000)));
    // a^2 mod 10^6 = 251001, (2a)^2 mod 10^6 = 4004. The carry
    // from the low limb is needed to recover an exact 1/5 tie.
    let a = 1_000_000_000_000_000_501;
    assert_eq!(payout_ppm(a, 2 * a), Ok((200_000, 800_000)));
    assert_eq!(payout_ppm(a - 1, 2 * a), Ok((199_999, 800_001)));
    // The denominator alone overflows, and 10^20 * PPM < MAX^2.
    assert_eq!(payout_ppm(10_000_000_000, x), Ok((0, PPM)));
    assert_eq!(payout_ppm(x, 1), Ok((999_999, 1)));
    assert_eq!(payout_ppm(0, 0), Err(InvalidStrike));
}

#[test]
fn minimum_gross_sale_is_allowed_only_while_trading() {
    let (mut m, mut p) = open();
    // X = 99039511, Y = 100990000, ceil(sqrt(D)) = 200009511.
    // (X + Y - 200009511) / 2 = 10000, fee = 100.
    assert_eq!(m.quote_sell(&p, 0, Storm, 19_805), Err(TradeTooSmall));
    let q = m.sell(&mut p, 0, Storm, 19_806, 0).unwrap();
    assert_eq!((q.out, q.fee), (9900, 100));
    assert_eq!(q.out + q.fee, MIN_TRADE);
    m.request_bell(120).unwrap();
    assert_eq!(m.quote_sell(&p, 120, Storm, SHARE), Err(TradingClosed));
    assert_eq!(m.sell(&mut p, 120, Storm, SHARE, 0), Err(TradingClosed));
}

#[test]
fn opening_checks_both_price_fields() {
    let (mut m, p) = fresh();
    for (samples, price) in [(0, 100), (1, 0), (1, -1)] {
        m.meter.samples = samples;
        m.meter.prev_price = price;
        assert_eq!(m.quote_buy(&p, 0, Storm, SHARE), Err(NoPrice));
    }
}

#[test]
fn either_outstanding_claims_or_escrow_protect_a_slot_at_open_and_settlement() {
    for (positions, escrow) in [(1, 0), (0, 1)] {
        let (mut m, mut p) = fresh();
        let occupied = SeasonResult {
            open_positions: positions,
            escrow,
            ..SeasonResult::default()
        };
        m.results[1] = occupied;
        assert_eq!(m.buy(&mut p, 0, Storm, SHARE, 0), Err(SlotOccupied));
        let (mut m, _) = drawing();
        m.results[1] = occupied;
        let before = m;
        assert_eq!(m.ring(1, [0; 32], 120), Err(SlotOccupied));
        assert_eq!(m, before);
    }
}

#[test]
fn reserves_must_each_be_positive_and_backed() {
    let (mut m, p) = open();
    let (s, c) = (m.storm_reserve, m.calm_reserve);
    let excess = m.collateral + 1;
    for (storm, calm) in [(0, c), (s, 0), (excess, c), (s, excess)] {
        m.storm_reserve = storm;
        m.calm_reserve = calm;
        assert_eq!(m.quote_buy(&p, 1, Storm, SHARE), Err(InvalidReserves));
    }
}

#[test]
fn harvest_rejects_zero_and_mismatched_season_ids() {
    let (mut m, mut p) = open();
    m.request_bell(120).unwrap();
    for id in [0, 1 + RESULT_SLOTS as u64] {
        p.season_id = id;
        let before = (m, p);
        assert_eq!(m.harvest(&mut p), Err(ResultMissing));
        assert_eq!((m, p), before);
    }
}

#[test]
fn nonzero_bell_uses_inclusive_seconds_and_excludes_later_returns() {
    let (mut m, mut p) = open();
    // First 91 seconds: a single +1% change, so sum_sq = 10^14.
    for t in 0..120 {
        m.record_tick(t, if t <= 90 { 101 } else { 200 }).unwrap();
    }
    m.request_bell(120).unwrap();
    let r = m.ring(1, [0; 32], 120).unwrap();
    // floor(10^14 / 91) = 1_098_901_098_901, K = 10^6.
    assert_eq!((r.bell, r.v, r.storm_ppm), (90, 1_098_901_098_901, 999_999));
    // floor(1970295 * 999999 / 10^6)
    assert_eq!(m.harvest(&mut p), Ok(1_970_293));
}

#[test]
fn amount_limits_and_coverage_boundary() {
    let (mut m, mut p) = fresh();
    assert_eq!(m.buy(&mut p, 0, Storm, 0, 0), Err(ZeroAmount));
    assert_eq!(
        m.buy(&mut p, 0, Storm, MIN_TRADE - 1, 0),
        Err(TradeTooSmall)
    );
    assert_eq!(
        m.buy(&mut p, 0, Storm, GRANT + 1, 0),
        Err(InsufficientBalance)
    );
    m.buy(&mut p, 0, Storm, MIN_TRADE, 0).unwrap();
    assert_eq!(m.sell(&mut p, 0, Calm, 1, 0), Err(InsufficientShares));
    let shares = p.storm;
    // Even the whole position gross-redeems at most 9900 after the buy fee.
    assert_eq!(m.sell(&mut p, 0, Storm, shares, 0), Err(TradeTooSmall));
    assert_eq!(m.harvest(&mut p), Err(SeasonActive));
    for t in 0..99 {
        m.record_tick(t, 101).unwrap();
        m.record_tick(t, 101).unwrap();
    }
    assert_eq!(m.request_bell(120), Ok(BellAction::Voided));
}

#[test]
fn harvest_checks_phase_even_for_a_previous_season() {
    let (mut m, mut p) = open();
    m.request_bell(120).unwrap();
    m.record_tick(120, 100).unwrap();
    m.buy(&mut PlayerState::new(GRANT), 120, Calm, SHARE, 0)
        .unwrap();
    m.phase = u8::MAX;
    let before = (m, p);
    assert_eq!(m.harvest(&mut p), Err(InvalidPhase));
    assert_eq!((m, p), before);
}

#[test]
fn signed_smoothing_truncates_towards_zero_on_both_slopes() {
    let (mut m, _) = fresh();
    m.config = Config::new(3, PPM, FEE_PPM, SEED_MAX).unwrap();
    m.meter.rate = 10;
    m.meter.second_sum = 2;
    m.record_tick(1, 100).unwrap();
    // 10 + trunc((2-10)/3) = 8. Then 8 + trunc((16-8)/3) = 10.
    assert_eq!(m.meter.rate, 8);
    m.meter.second_sum = 16;
    m.record_tick(2, 100).unwrap();
    assert_eq!(m.meter.rate, 10);
    // floor(1_000_001 * 1_500_000 / 1_000_000)
    assert_eq!(math::strike(1_000_001, 1_500_000), 1_500_001);
}

#[test]
fn perfect_square_and_fee_rounding_boundaries() {
    // D = (18-12)^2 + 4*72 = 324. c = (18+12-18)/2 = 6.
    assert_eq!(math::redeem(18, 12, 72), Ok(6));
    assert_eq!(math::fee(100, 10_000), Ok(1));
    assert_eq!(math::fee(101, 10_000), Ok(2));
    assert_eq!(math::fee(10_000, 999_999), Err(FeeConsumesTrade));
}

#[test]
fn settlement_orders_at_the_deadline() {
    // 0 callback, 1 request, 2 explicit void. A callback before the first
    // request cannot draw, but even that path must void at the deadline.
    for drawing in [false, true] {
        let (mut base, _) = open();
        for t in 0..100 {
            base.record_tick(t, 100).unwrap();
        }
        if drawing {
            base.request_bell(500).unwrap();
        }
        for now in [719, 720, 721] {
            let mut reference = None;
            for order in [
                [0, 1, 2],
                [0, 2, 1],
                [1, 0, 2],
                [1, 2, 0],
                [2, 0, 1],
                [2, 1, 0],
            ] {
                let mut m = base;
                for action in order {
                    let before = m;
                    let result = match action {
                        0 => m.ring(1, [0; 32], now).map(|_| ()),
                        1 => m.request_bell(now).map(|_| ()),
                        _ => m.void_expired(now).map(|_| ()),
                    };
                    if before.phase() == Ok(Phase::Idle)
                        || (now == 719
                            && (action == 2 || (action == 0 && before.phase() == Ok(Phase::Live))))
                    {
                        assert!(result.is_err());
                        assert_eq!(m, before);
                    } else {
                        result.unwrap();
                        if now >= 720 {
                            assert_eq!(m.phase(), Ok(Phase::Idle));
                            assert_eq!(m.results[1].storm_ppm, PPM / 2);
                            assert!(m.results[1].is_void().unwrap());
                        }
                    }
                }
                if now == 719 && m.phase() == Ok(Phase::Drawing) {
                    m.ring(1, [0; 32], now).unwrap();
                }
                assert_eq!(m.phase(), Ok(Phase::Idle));
                let payout = (m.results[1], m.treasury);
                assert_eq!(*reference.get_or_insert(payout), payout);
                assert_eq!(m.results[1].void_reason, if now >= 720 { 2 } else { 0 });
                assert_eq!(m.results[1].void, u8::from(now >= 720));
                assert_eq!(m.last_at, now);
            }
        }
    }
}

#[test]
fn failed_vrf_transactions_do_not_lock_live_market() {
    let (mut m, mut p) = open();
    for t in 0..100 {
        m.record_tick(t, 100).unwrap();
    }
    for t in [120, 450, 719] {
        let mut rolled_back = m;
        assert_eq!(
            rolled_back.request_bell(t),
            Ok(BellAction::RequestRandomness)
        );
    }
    assert_eq!(m.void_expired(719), Err(BellNotExpired));
    assert!(m.void_expired(720).unwrap().is_void().unwrap());
    assert!(m.harvest(&mut p).unwrap() > 0);
}

#[test]
fn opening_closes_the_pending_second_once() {
    let mut m = MarketState::new(BANK);
    for t in -299..=0 {
        m.record_tick(t, 100).unwrap();
    }
    m.record_tick(0, 101).unwrap();
    let mut after = m;
    let mut p = PlayerState::new(GRANT);
    let quote = after.quote_buy(&p, 1, Storm, SHARE).unwrap();
    assert_eq!(after, m);
    assert_eq!(after.buy(&mut p, 1, Storm, SHARE, u64::MAX), Err(Slippage));
    assert_eq!(after, m);
    assert_eq!(after.buy(&mut p, 1, Storm, SHARE, 0), Ok(quote));
    after.record_tick(1, 101).unwrap();
    m.record_tick(1, 101).unwrap();
    m.buy(&mut PlayerState::new(GRANT), 1, Storm, SHARE, 0)
        .unwrap();
    assert_eq!(quote.k, after.k);
    assert_eq!(after.k, 100_000_000_000_000 / 300);
    assert_eq!(m.k, after.k);
    assert_eq!(m.meter, after.meter);
    assert_eq!(after.meter.measured_seconds, 300);
}

#[test]
fn stale_tick_prevents_trading_on_clock_rollback() {
    let (mut m, mut p) = open();
    m.record_tick(89, 101).unwrap();
    let mut expected = m;
    expected.last_at = 90;
    expected.meter.stale_ticks += 1;
    m.record_tick(90, 0).unwrap();
    assert_eq!(m.buy(&mut p, 89, Storm, SHARE, 0), Err(TradingClosed));
    assert_eq!(m, expected);
}

#[test]
fn publication_is_checked_at_tick_and_open() {
    for age in [-3, -2, 0, 5, 6] {
        assert_eq!(is_fresh(0, -age), (-2..=5).contains(&age));
    }
    assert!(!is_fresh(i64::MAX, i64::MIN));
    assert!(!is_fresh(i64::MIN, i64::MAX));
    let (mut m, mut p) = fresh();
    m.record_price(1, 200, -4).unwrap();
    m.record_price(1, 300, 4).unwrap();
    assert_eq!((m.meter.prev_price, m.published_at), (200, -4));
    assert!(m.quote_buy(&p, 1, Calm, SHARE).is_ok());
    assert_eq!(m.quote_buy(&p, 2, Calm, SHARE), Err(StalePrice));
    assert_eq!(m.buy(&mut p, 2, Calm, SHARE, 0), Err(StalePrice));
}

#[test]
fn unchanged_opening_tick_after_a_gap_gives_the_same_strike() {
    let (mut base, p) = fresh();
    base.record_price(0, 101, 2).unwrap();
    for now in 2..=7 {
        let (mut before, mut after) = (base, base);
        let (mut a, mut b) = (p, p);
        before.record_tick(now, 101).unwrap();
        before.buy(&mut a, now, Storm, SHARE, 0).unwrap();
        let q = after.quote_buy(&b, now, Storm, SHARE).unwrap();
        after.buy(&mut b, now, Storm, SHARE, 0).unwrap();
        assert_eq!(q.k, before.k);
        assert_eq!(after.k, before.k);
        after.record_tick(now, 101).unwrap();
        assert_eq!(after.meter, before.meter);

        // A subsequent move must still be spread over the real observation gap.
        let mut delayed = base;
        let mut c = p;
        delayed.buy(&mut c, now, Storm, SHARE, 0).unwrap();
        delayed.record_tick(now + 1, 102).unwrap();
        let mut uninterrupted = base;
        uninterrupted.record_tick(now + 1, 102).unwrap();
        assert_eq!(delayed.meter, uninterrupted.meter);
    }
}

#[test]
fn deadline_precedes_coverage_and_never_voids_another_season() {
    let (mut m, _) = open();
    let before = m;
    assert_eq!(m.ring(0, [0; 32], 720), Err(WrongSeason));
    assert_eq!(m, before);
    assert_eq!(m.request_bell(720), Ok(BellAction::Voided));
    assert_eq!(m.results[1].void_reason, 2);
    let mut early = before;
    assert_eq!(early.request_bell(719), Ok(BellAction::Voided));
    assert_eq!(early.results[1].void_reason, 1);
}
