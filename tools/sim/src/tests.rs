use super::*;
use input::{Feed, Segment, Tick};
use players::Scenario;
use rand::{rngs::SmallRng, RngExt, SeedableRng};
use std::path::Path;
use volgarden_domain::{Config, PPM, SEASON_SECONDS, WARMUP_SECONDS};

fn options() -> Options {
    Options::parse_from(["sim", "tests/data"])
}

fn walk(seconds: usize, double_at: usize) -> Feed {
    let mut rng = SmallRng::seed_from_u64(771);
    let mut price = 1_000_000_000_i64;
    let prices = (0..seconds * 10)
        .map(|tick| {
            let scale = if tick / 10 < double_at { 1 } else { 2 };
            price += rng.random_range(-15_000..=15_000) * scale;
            Tick {
                price,
                published: (tick / 10) as i64,
            }
        })
        .collect();
    Feed {
        name: "walk".into(),
        segments: vec![Segment {
            first_tick: 0,
            prices,
        }],
    }
}

#[test]
fn crank_uses_latest_received_price_and_splits_strictly_over_ten_seconds() {
    let feeds = input::read(Path::new("tests/data"), 10).unwrap();
    assert_eq!(feeds.len(), 3);
    let a = &feeds[0].segments;
    assert_eq!(a.len(), 2);
    assert_eq!(a[0].prices.len(), 162);
    assert_eq!(
        a[0].prices[..3].iter().map(|t| t.price).collect::<Vec<_>>(),
        [100, 102, 102]
    );
    assert_eq!(a[0].prices[59].price, 102);
    assert_eq!(a[0].prices[60].price, 0);
    assert_eq!(a[0].prices[61].price, 0);
    assert_eq!(a[1].first_tick, 262);
    assert_eq!(a[1].prices.len(), 1);
    assert_eq!(a[1].prices[0].price, 107);
    let b = &feeds[1].segments;
    assert_eq!(b[0].prices[0].price, 200);
    assert_eq!(b[0].prices[1].price, 0);
    assert_eq!(b[0].prices[61].price, 210);
    assert_eq!(b[1].prices.len(), 1);
    assert_eq!(b[1].prices[0].price, 0);
}

#[test]
fn stationary_walk_has_fair_median_and_limited_informed_profit() {
    let feed = walk(36_000, usize::MAX);
    let data = replay::run(&feed, Config::default(), Scenario::Informed, &options())
        .unwrap()
        .seasons;
    let stats = report::summarize(&data, &options()).unwrap();
    eprintln!(
        "{} seasons, median {} ppm, informed {:.6} DEW ({:.6}% of seed)",
        data.len(),
        stats.payout_ppm[2],
        stats.informed_mean_dew,
        stats.informed_mean_pct
    );
    assert!(data.len() > 200);
    assert!(stats.payout_ppm[2].abs_diff(PPM / 2) < 25_000);
    assert!(stats.informed_mean_pct < 3.0);
    assert!(stats.bell_spread_mean_ppm > 0.0);
    assert!(stats.pool_mean_pct.abs() < 3.0);
    assert!(stats.storm_ci95_pct.is_some());
}

const OPEN: usize = WARMUP_SECONDS as usize;
const END: usize = OPEN + SEASON_SECONDS as usize;

#[test]
fn doubling_volatility_mid_season_favors_storm_for_every_bell() {
    let feed = walk(END, OPEN + SEASON_SECONDS as usize / 2);
    let data = replay::run(&feed, Config::default(), Scenario::Noise, &options())
        .unwrap()
        .seasons;
    assert_eq!(data.len(), 1);
    assert!(data[0].bell_min_ppm > PPM / 2);
    assert!(data[0].bell_min_ppm <= data[0].storm_ppm);
    assert!(data[0].storm_ppm <= data[0].bell_max_ppm);
}

#[test]
fn frozen_is_calm_and_each_segment_needs_a_full_warmup() {
    let mut feed = walk(END, usize::MAX);
    for tick in &mut feed.segments[0].prices {
        tick.price = 100;
    }
    feed.segments.push(Segment {
        first_tick: 5000,
        prices: (5000..8000)
            .map(|t| Tick {
                price: 100,
                published: t / 10,
            })
            .collect(),
    });
    let data = replay::run(&feed, Config::default(), Scenario::Informed, &options())
        .unwrap()
        .seasons;
    assert_eq!(data.len(), 1);
    assert_eq!(data[0].storm_ppm, 0);
    assert_eq!(data[0].changes, 0);
    assert!(data[0].informed > 0);
}

#[test]
fn stale_ticks_make_a_void_instead_of_calm() {
    let mut feed = walk(END, usize::MAX);
    for tick in &mut feed.segments[0].prices[(END - 25) * 10..] {
        tick.price = 0;
    }
    let data = replay::run(&feed, Config::default(), Scenario::Noise, &options())
        .unwrap()
        .seasons;
    assert_eq!(data.len(), 1);
    assert!(data[0].void);
    assert_eq!(data[0].storm_ppm, PPM / 2);
    assert_eq!(data[0].bell_max_ppm, data[0].bell_min_ppm);
}

#[test]
fn dew_is_conserved_across_trades_bells_harvests_and_result_ring_reuse() {
    // The test build checks the vault invariant through replay, including open positions.
    let feed = walk(6500, usize::MAX);
    let mut options = options();
    options.trend = true;
    for scenario in options.scenarios() {
        let data = replay::run(&feed, Config::default(), scenario, &options)
            .unwrap()
            .seasons;
        assert!(data.len() > volgarden_domain::RESULT_SLOTS);
    }
}

#[test]
fn seeded_json_is_byte_identical_across_thread_counts_and_scenarios_are_paired() {
    let feed = [walk(2000, usize::MAX)];
    let run = |threads| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build()
            .unwrap()
            .install(|| serde_json::to_vec(&simulate(&feed, &options()).unwrap()).unwrap())
    };
    let bytes = run(1);
    assert_eq!(bytes, run(3));
    let rows: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 5);
    for row in rows {
        assert_eq!(row["payout_ppm"], rows[0]["payout_ppm"]);
        assert_eq!(row["seasons"], rows[0]["seasons"]);
    }
    assert_ne!(rows[1]["pool_mean_pct"], rows[0]["pool_mean_pct"]);
}

#[test]
fn sweep_has_all_84_distinct_configurations_and_keeps_seed() {
    let opts = Options::parse_from(["sim", ".", "--sweep", "--seed-dew", "250"]);
    let configs = opts.configurations().unwrap();
    let keys: std::collections::BTreeSet<_> = configs
        .iter()
        .map(|c| (c.rate_window, c.strike_mul_ppm, c.fee_ppm))
        .collect();
    assert_eq!(configs.len(), 84);
    assert_eq!(keys.len(), 84);
    assert!(configs
        .iter()
        .all(|c| c.seed_max == 250 * volgarden_domain::SHARE));
}

#[test]
fn informed_windows_limit_exposure_and_margin_can_rule_out_all_trades() {
    let mut feed = walk(END, usize::MAX);
    for tick in &mut feed.segments[0].prices {
        tick.price = 100;
    }
    let mut opts = Options::parse_from(["sim", ".", "--informed-max-dew", "1"]);
    let profit = |scenario, options: &Options| {
        let run = replay::run(&feed, Config::default(), scenario, options).unwrap();
        run.seasons[0].informed as f64 / volgarden_domain::SHARE as f64
    };
    assert!((0.95..1.0).contains(&profit(Scenario::InformedFirst, &opts)));
    assert!((9.5..10.0).contains(&profit(Scenario::InformedLast10, &opts)));
    assert!((80.0..90.0).contains(&profit(Scenario::Informed, &opts)));
    opts.margin_ppm = PPM;
    assert_eq!(profit(Scenario::Informed, &opts), 0.0);
}

#[test]
fn pool_return_uses_actual_seed_and_exhaustion_is_visible() {
    let opts = Options::parse_from(["sim", ".", "--treasury-dew", "1000"]);
    let mut feed = walk(1000, usize::MAX);
    for tick in &mut feed.segments[0].prices {
        tick.price = 100;
    }
    let run = replay::run(&feed, Config::default(), Scenario::Informed, &opts).unwrap();
    assert_eq!(run.exhausted_segments, 1);
    assert_eq!(run.seasons.len(), 1);
    assert_eq!(run.seasons[0].seed, volgarden_domain::SEED_MIN);
    let stats = report::summarize(&run.seasons, &opts).unwrap();
    assert!(stats.pool_mean_pct < -50.0);
    assert!((stats.pool_mean_pct + stats.informed_mean_pct).abs() < 0.02);
    assert!(stats.storm_ci95_pct.is_none());
}

#[test]
fn bootstrap_respects_segment_breaks_and_void_is_a_tie() {
    let outcome = |segment, storm_ppm, pool| replay::Outcome {
        segment,
        storm_ppm,
        void: storm_ppm == PPM / 2,
        bell_min_ppm: storm_ppm,
        bell_max_ppm: storm_ppm,
        seed: 100,
        pool,
        pool_by_bell: [pool; replay::BELLS],
        informed: 0,
        changes: 0,
    };
    let seasons = vec![
        outcome(0, PPM, -20),
        outcome(0, PPM, -20),
        outcome(1, PPM / 2, 10),
        outcome(1, PPM / 2, 10),
    ];
    // Each segment fits in one block. The two resampled blocks must be
    // independent even when their combined length is below the block size.
    let stats = serde_json::to_value(report::summarize(&seasons, &options())).unwrap();
    assert_eq!(stats["storm_pct"], 50.0);
    assert_eq!(stats["void_pct"], 50.0);
    assert_eq!(stats["storm_ci95_pct"], serde_json::json!([0.0, 100.0]));
    assert_eq!(stats["pool_ci95_pct"], serde_json::json!([-20.0, 10.0]));
    assert_eq!(stats["pool_mean_pct"], -5.0);
    assert_eq!(stats["pool_worst_sampled_pct"], -20.0);
}

#[test]
fn changing_only_fee_preserves_seeded_bells_and_season_boundaries() {
    let feed = walk(3000, usize::MAX);
    let results = |fee_ppm, opts: &Options| {
        let config = Config {
            fee_ppm,
            ..Config::default()
        };
        replay::run(&feed, config, Scenario::NoiseInformed, opts)
            .unwrap()
            .seasons
            .into_iter()
            .map(|s| (s.storm_ppm, s.changes))
            .collect::<Vec<_>>()
    };
    let mut opts = options();
    let baseline = results(10_000, &opts);
    assert_eq!(results(30_000, &opts), baseline);
    opts.rng_seed += 1;
    assert_ne!(results(10_000, &opts), baseline);
}

#[test]
fn report_excludes_unfinished_and_compares_every_bell() {
    let opts = options();
    for seconds in [END - 1, END] {
        let feed = walk(seconds, OPEN + 60);
        let run = replay::run(&feed, Config::default(), Scenario::Noise, &opts).unwrap();
        let row = serde_json::to_value(report::Row::new(
            &feed,
            Config::default(),
            Scenario::Noise,
            &run,
            &opts,
        ))
        .unwrap();
        assert_eq!(row["unfinished_seasons"], usize::from(seconds < END));
        if seconds == END {
            let value = |key: &str| row[key].as_f64().unwrap();
            assert!(row.get("pool_worst_pct").is_none());
            assert_eq!(value("pool_worst_sampled_pct"), value("pool_mean_pct"));
            let min = value("pool_all_bells_min_pct");
            let max = value("pool_all_bells_max_pct");
            assert!(
                min < value("pool_all_bells_mean_pct") && value("pool_all_bells_mean_pct") < max
            );
            assert!((min..=max).contains(&value("pool_mean_pct")));
        }
    }
}

#[test]
fn informed_search_matches_exhaustive_quotes_including_a_partial_last_step() {
    use players::Players;
    use volgarden_domain::{MarketState, PlayerState, Side, GRANT, MIN_TRADE, SHARE};
    let mut opts = options();
    let mut rng = SmallRng::seed_from_u64(42);
    for cap in [
        MIN_TRADE * 2,
        MIN_TRADE * 3 + 4357,
        MIN_TRADE * 12,
        MIN_TRADE * 16 - 1,
    ] {
        let mut m = MarketState::new(100_000 * SHARE);
        for t in -300..=0 {
            m.record_tick(t, 100).unwrap();
        }
        m.buy(&mut PlayerState::new(GRANT), 0, Side::Storm, MIN_TRADE, 0)
            .unwrap();
        let mut players = Players::new(GRANT);
        opts.informed_max_dew = cap;
        // A flat feed forecasts Calm paying exactly one DEW per share.
        let best = (MIN_TRADE..=cap)
            .map(|a| {
                m.quote_buy(&players.informed, 0, Side::Calm, a)
                    .unwrap()
                    .out
                    - a
            })
            .max()
            .unwrap();
        players
            .trade(&mut m, 0, Scenario::Informed, &opts, &mut rng)
            .unwrap();
        assert_eq!(players.informed.calm - players.informed.invested, best);
        assert_eq!(players.informed.invested, cap);
    }
}
