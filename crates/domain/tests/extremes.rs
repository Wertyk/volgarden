use proptest::prelude::*;
use volgarden_domain::*;

fn signed() -> impl Strategy<Value = i64> {
    prop_oneof![
        Just(i64::MIN),
        Just(i64::MAX),
        Just(-1),
        Just(0),
        Just(1),
        any::<i64>()
    ]
}

fn unsigned() -> impl Strategy<Value = u64> {
    prop_oneof![
        Just(0),
        Just(1),
        Just(MIN_TRADE),
        Just(u64::MAX),
        any::<u64>()
    ]
}

proptest! {
    #![proptest_config(ProptestConfig {
        failure_persistence: Some(Box::new(proptest::test_runner::FileFailurePersistence::WithSource("regressions"))),
        ..ProptestConfig::default()
    })]
    #[test]
    fn complementary_monotone_payoffs(a in unsigned(), b in unsigned(), k in 1u64..=u64::MAX) {
        let (low,calm_low) = payout_ppm(a.min(b),k).unwrap();
        let (high,calm_high) = payout_ppm(a.max(b),k).unwrap();
        prop_assert_eq!(low+calm_low,PPM);
        prop_assert_eq!(high+calm_high,PPM);
        prop_assert!(low <= high);
        prop_assert_eq!(payout_ppm(k,k).unwrap(),(500_000,500_000));
        prop_assert_eq!(payout(a,a,low).unwrap(),a);
    }

    #[test]
    fn extreme_transactions(
        start in signed(), now in signed(), price in signed(), amount in unsigned(),
        min_out in unsigned(), reserve in unsigned(), balance in unsigned(), seed in any::<[u8;32]>()
    ) {
        let mut m = MarketState::new(reserve);
        let mut p = PlayerState::new(balance);
        m.record_tick(start,i64::MAX).unwrap();
        // A pre-warmed account lets us exercise trades even at i64::MIN.
        m.meter.measured_seconds = WARMUP_SECONDS;
        m.meter.n = WARMUP_SECONDS;
        let _ = m.record_tick(start,price);
        let _ = m.record_stale_tick(start);
        // Ensure later probes also cover an actual open position.
        if m.buy(&mut p,start,Side::Storm,amount,min_out).is_err() {
            m.treasury = 10*SEED_MIN;
            p.balance = GRANT;
            m.buy(&mut p,start,Side::Storm,SHARE,0).unwrap();
        }
        let _ = m.record_tick(now, price);
        let _ = m.record_tick(now, i64::MAX);
        let _ = m.quote_buy(&p,now,Side::Calm,amount);
        let _ = m.buy(&mut p,now,Side::Calm,amount,min_out);
        let _ = m.quote_sell(&p,now,Side::Storm,amount);
        let _ = m.sell(&mut p,now,Side::Storm,amount,min_out);
        let _ = m.request_bell(now);
        let _ = m.void_expired(now);
        let _ = m.ring(m.season_id,seed,now);
        let _ = m.harvest(&mut p);
        let _ = payout_ppm(amount,reserve);
        let _ = payout(amount,balance,min_out);
    }

    #[test]
    fn arbitrary_pod_counters_and_reserves(
        now in signed(), price in signed(), amount in unsigned(), value in unsigned(),
        count in any::<u8>(), phase in 0u8..=3, seed in any::<[u8;32]>()
    ) {
        let mut m = MarketState::new(value);
        let mut p = PlayerState::new(value);
        m.phase = phase;
        m.season_id = value;
        m.k = value;
        m.filled = count;
        m.covered_seconds = count;
        m.meter.prev_price = price;
        m.meter.samples = value;
        m.meter.rate = value;
        m.meter.n = value as u32;
        m.meter.measured_seconds = value as u32;
        m.meter.second_sum = value;
        m.sum_sq = value;
        m.storm_reserve = value;
        m.calm_reserve = value;
        m.collateral = u64::MAX;
        m.open_positions = value as u32;
        p.season_id = value;
        p.storm = amount;
        p.calm = value;
        let _ = m.record_tick(now,1);
        let _ = m.buy(&mut p,now,Side::Storm,amount,0);
        let _ = m.sell(&mut p,now,Side::Storm,amount,0);
        let _ = m.request_bell(now);
        let _ = m.ring(value,seed,now);
        let _ = m.void_expired(now);
        let _ = m.harvest(&mut p);
    }
}

#[test]
fn full_time_span_and_amount_overflows_are_atomic() {
    let mut m = MarketState::new(10 * SEED_MIN);
    let mut p = PlayerState::new(u64::MAX);
    m.record_tick(i64::MIN, 1).unwrap();
    assert_eq!(m.last_at, i64::MIN);
    m.meter.measured_seconds = WARMUP_SECONDS;
    m.meter.n = 1;
    // With no fee, seed + MAX cannot fit.
    m.config = Config::new(1, PPM, 0, SEED_MIN).unwrap();
    let before = (m, p);
    assert_eq!(
        m.buy(&mut p, i64::MIN, Side::Storm, u64::MAX, 0),
        Err(MarketError::Overflow)
    );
    assert_eq!((m, p), before);
    m.buy(&mut p, i64::MIN, Side::Storm, SHARE, 0).unwrap();
    m.record_tick(i64::MAX, i64::MAX).unwrap();
    assert_eq!(m.request_bell(i64::MAX), Ok(BellAction::Voided));
    m.record_tick(i64::MIN, 1).unwrap();
    assert_eq!((m.last_at, m.meter.last_tick_at), (i64::MAX, i64::MAX));
    m.meter.stale_ticks = u64::MAX;
    assert_eq!(m.record_stale_tick(i64::MAX), Err(MarketError::Overflow));
    m.meter.samples = u64::MAX;
    let before = m;
    assert_eq!(m.record_tick(i64::MAX, 1), Err(MarketError::Overflow));
    assert_eq!(m, before);
}
