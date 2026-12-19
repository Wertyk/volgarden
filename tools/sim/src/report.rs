use crate::{
    input::Feed,
    options::Options,
    players::Scenario,
    replay::{Outcome, Run, BELLS},
};
use rand::{rngs::SmallRng, RngExt, SeedableRng};
use serde::Serialize;
use std::io::{self, Write};
use volgarden_domain::{Config, PPM, SHARE};

#[derive(Serialize)]
pub struct Row {
    feed: String,
    rate_window: u32,
    strike_mul_ppm: u64,
    fee_ppm: u32,
    seed_max_dew: f64,
    scenario: &'static str,
    rng_seed: u64,
    block: usize,
    resamples: usize,
    max_gap_seconds: u32,
    segments: usize,
    unfinished_seasons: usize,
    exhausted_segments: usize,
    seasons: usize,
    #[serde(flatten)]
    stats: Option<Stats>,
}

impl Row {
    pub fn new(feed: &Feed, config: Config, scenario: Scenario, run: &Run, opts: &Options) -> Self {
        Self {
            feed: feed.name.clone(),
            rate_window: config.rate_window,
            strike_mul_ppm: config.strike_mul_ppm,
            fee_ppm: config.fee_ppm,
            seed_max_dew: config.seed_max as f64 / SHARE as f64,
            scenario: scenario.name(),
            rng_seed: opts.rng_seed,
            block: opts.block.get(),
            resamples: opts.resamples.get(),
            max_gap_seconds: opts.max_gap_seconds,
            segments: feed.segments.len(),
            unfinished_seasons: run.unfinished_seasons,
            exhausted_segments: run.exhausted_segments,
            seasons: run.seasons.len(),
            stats: summarize(&run.seasons, opts),
        }
    }
}

#[derive(Serialize)]
pub struct Stats {
    storm_pct: f64,
    pub storm_ci95_pct: Option<[f64; 2]>,
    pub payout_ppm: [u64; 5],
    void_pct: f64,
    pub pool_mean_pct: f64,
    pool_ci95_pct: Option<[f64; 2]>,
    pool_worst_sampled_pct: f64,
    pool_all_bells_min_pct: f64,
    pool_all_bells_mean_pct: f64,
    pool_all_bells_max_pct: f64,
    pool_by_season_pct: Vec<[f64; 3]>,
    pub informed_mean_dew: f64,
    pub informed_mean_pct: f64,
    changes_mean: f64,
    pub bell_spread_mean_ppm: f64,
    bell_spread_max_ppm: u64,
}

fn pool_pct(s: &Outcome) -> f64 {
    100.0 * s.pool as f64 / s.seed as f64
}

pub fn summarize(data: &[Outcome], opts: &Options) -> Option<Stats> {
    if data.is_empty() {
        return None;
    }
    let n = data.len() as f64;
    let mut payouts: Vec<_> = data.iter().map(|s| s.storm_ppm).collect();
    payouts.sort_unstable();
    let spread = |s: &Outcome| s.bell_max_ppm - s.bell_min_ppm;
    let (storm_ci95_pct, pool_ci95_pct) = intervals(data, opts).unzip();
    let pool_by_season_pct: Vec<_> = data
        .iter()
        .map(|s| {
            let pct = |net: i128| 100.0 * net as f64 / s.seed as f64;
            let bells = s.pool_by_bell;
            [
                pct(*bells.iter().min().unwrap()),
                pct(bells.iter().sum()) / BELLS as f64,
                pct(*bells.iter().max().unwrap()),
            ]
        })
        .collect();
    Some(Stats {
        storm_pct: 100.0 * data.iter().filter(|s| s.storm_ppm > PPM / 2).count() as f64 / n,
        storm_ci95_pct,
        payout_ppm: [10, 25, 50, 75, 90].map(|p| payouts[(p * data.len()).div_ceil(100) - 1]),
        void_pct: 100.0 * data.iter().filter(|s| s.void).count() as f64 / n,
        pool_mean_pct: data.iter().map(pool_pct).sum::<f64>() / n,
        pool_ci95_pct,
        pool_worst_sampled_pct: data.iter().map(pool_pct).fold(f64::INFINITY, f64::min),
        pool_all_bells_min_pct: pool_by_season_pct
            .iter()
            .map(|x| x[0])
            .fold(f64::INFINITY, f64::min),
        pool_all_bells_mean_pct: pool_by_season_pct.iter().map(|x| x[1]).sum::<f64>() / n,
        pool_all_bells_max_pct: pool_by_season_pct
            .iter()
            .map(|x| x[2])
            .fold(f64::NEG_INFINITY, f64::max),
        pool_by_season_pct,
        informed_mean_dew: data.iter().map(|s| s.informed).sum::<i128>() as f64 / SHARE as f64 / n,
        informed_mean_pct: data
            .iter()
            .map(|s| 100.0 * s.informed as f64 / s.seed as f64)
            .sum::<f64>()
            / n,
        changes_mean: data.iter().map(|s| s.changes as f64).sum::<f64>() / n,
        bell_spread_mean_ppm: data.iter().map(|s| spread(s) as f64).sum::<f64>() / n,
        bell_spread_max_ppm: data.iter().map(spread).max()?,
    })
}

// Non-overlapping block bootstrap. Keep short tails and weight by the number of
// sampled seasons. No block straddles the reset between two recordings.
fn intervals(data: &[Outcome], opts: &Options) -> Option<([f64; 2], [f64; 2])> {
    let mut blocks = Vec::new();
    for segment in data.chunk_by(|a, b| a.segment == b.segment) {
        for block in segment.chunks(opts.block.get()) {
            let wins = block.iter().filter(|s| s.storm_ppm > PPM / 2).count();
            blocks.push((block.len(), wins, block.iter().map(pool_pct).sum::<f64>()));
        }
    }
    if blocks.len() < 2 {
        return None;
    }
    let mut rng = SmallRng::seed_from_u64(opts.rng_seed);
    let mut storm = Vec::with_capacity(opts.resamples.get());
    let mut pool = Vec::with_capacity(opts.resamples.get());
    for _ in 0..opts.resamples.get() {
        let (mut n, mut wins, mut net) = (0, 0, 0.0);
        for _ in 0..blocks.len() {
            let (len, w, result) = blocks[rng.random_range(0..blocks.len())];
            n += len;
            wins += w;
            net += result;
        }
        storm.push(100.0 * wins as f64 / n as f64);
        pool.push(net / n as f64);
    }
    let bounds = |mut samples: Vec<f64>| {
        samples.sort_unstable_by(f64::total_cmp);
        [1, 39].map(|q| samples[(q * samples.len()).div_ceil(40) - 1])
    };
    Some((bounds(storm), bounds(pool)))
}

fn estimate(value: f64, ci: Option<[f64; 2]>) -> String {
    match ci {
        Some([lo, hi]) => format!("{value:.3} [{lo:.3}, {hi:.3}]"),
        None => format!("{value:.3} [n/a]"),
    }
}

pub fn markdown(out: &mut impl Write, rows: &[Row]) -> io::Result<()> {
    writeln!(out, "| Feed | Window s | Strike ppm | Fee ppm | Seed cap DEW | Scenario | Max gap s | Segments / exhausted | Seasons / unfinished | Storm % [95% CI] | P10 / 25 / 50 / 75 / 90 ppm | VOID % | Pool % [95% CI] | Worst sampled return % | All bells min / mean / max % | Informed DEW | Informed % | Changes | Bell range mean / max ppm |")?;
    writeln!(
        out,
        "|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|"
    )?;
    for r in rows {
        let feed = r.feed.replace('|', "\\|").replace(['\n', '\r'], " ");
        write!(
            out,
            "| {feed} | {} | {} | {} | {} | {} | {} | {} / {} | {} / {} |",
            r.rate_window,
            r.strike_mul_ppm,
            r.fee_ppm,
            r.seed_max_dew,
            r.scenario,
            r.max_gap_seconds,
            r.segments,
            r.exhausted_segments,
            r.seasons,
            r.unfinished_seasons
        )?;
        if let Some(s) = &r.stats {
            let [a, b, c, d, e] = s.payout_ppm;
            writeln!(out, " {} | {a} / {b} / {c} / {d} / {e} | {:.2} | {} | {:.3} | {:.3} / {:.3} / {:.3} | {:.6} | {:.3} | {:.1} | {:.1} / {} |",
                estimate(s.storm_pct, s.storm_ci95_pct), s.void_pct,
                estimate(s.pool_mean_pct, s.pool_ci95_pct), s.pool_worst_sampled_pct,
                s.pool_all_bells_min_pct, s.pool_all_bells_mean_pct, s.pool_all_bells_max_pct,
                s.informed_mean_dew, s.informed_mean_pct, s.changes_mean,
                s.bell_spread_mean_ppm, s.bell_spread_max_ppm)?;
        } else {
            writeln!(out, " — | — | — | — | — | — | — | — | — | — |")?;
        }
    }
    Ok(())
}
