use crate::players::Scenario;
use anyhow::{anyhow, ensure, Result};
use clap::Parser;
use std::{num::NonZeroUsize, path::PathBuf};
use volgarden_domain::{
    Config, DEW_DECIMALS, FEE_PPM, MIN_TRADE, PPM, RATE_WINDOW, SEED_MAX, SHARE, STRIKE_MUL_PPM,
};

/// Replay headerless price CSVs. By default stdout includes both Markdown and JSON.
#[derive(Parser)]
pub struct Options {
    pub directory: PathBuf,
    /// Write JSON here and Markdown to stdout. Use - for JSON alone on stdout.
    #[arg(long)]
    pub json: Option<PathBuf>,
    /// Keep a continuous crank across gaps up to this many seconds, inclusive.
    #[arg(long, default_value_t = 60)]
    pub max_gap_seconds: u32,
    /// Run all 84 window, multiplier and fee combinations.
    #[arg(long, conflicts_with_all = ["rate_window", "strike_mul_ppm", "fee_ppm"])]
    pub sweep: bool,
    #[arg(long, default_value_t = RATE_WINDOW)]
    pub rate_window: u32,
    #[arg(long, default_value_t = STRIKE_MUL_PPM)]
    pub strike_mul_ppm: u64,
    #[arg(long, default_value_t = FEE_PPM)]
    pub fee_ppm: u32,
    /// PRNG seed, shared across configurations, scenarios and feeds.
    #[arg(long, default_value_t = 42)]
    pub rng_seed: u64,
    /// Pool seed cap in DEW.
    #[arg(long, value_parser = dew, default_value_t = SEED_MAX / SHARE)]
    pub seed_dew: u64,
    /// Starting treasury per segment.
    #[arg(long, value_parser = dew, default_value = "1000000")]
    pub treasury_dew: u64,
    /// Starting balance per strategy wallet and opener, per segment.
    #[arg(long, value_parser = dew, default_value = "1000000")]
    pub wallet_dew: u64,
    #[arg(long, value_parser = dew, default_value = "0.01")]
    pub opening_dew: u64,
    #[arg(long, value_parser = dew, default_value = "1")]
    pub noise_min_dew: u64,
    #[arg(long, value_parser = dew, default_value = "50")]
    pub noise_max_dew: u64,
    /// Maximum informed order, per trading second.
    #[arg(long, value_parser = dew, default_value = "5000")]
    pub informed_max_dew: u64,
    /// Extra required edge in price points per million.
    #[arg(long, default_value_t = 2000)]
    pub margin_ppm: u64,
    /// Add a sixth scenario with noise and a trend follower.
    #[arg(long)]
    pub trend: bool,
    #[arg(long, value_parser = dew, default_value = "10")]
    pub trend_dew: u64,
    /// Number of consecutive seasons per bootstrap block.
    #[arg(long, default_value = "10")]
    pub block: NonZeroUsize,
    #[arg(long, default_value = "1000")]
    pub resamples: NonZeroUsize,
}

fn dew(value: &str) -> Result<u64, &'static str> {
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    let digits = usize::from(DEW_DECIMALS);
    if fraction.len() > digits || !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid DEW fraction");
    }
    format!("{whole}{fraction:0<digits$}")
        .parse()
        .map_err(|_| "invalid DEW amount")
}

impl Options {
    pub fn scenarios(&self) -> Vec<Scenario> {
        use Scenario::*;
        let mut scenarios = vec![
            Noise,
            NoiseInformed,
            Informed,
            InformedLast10,
            InformedFirst,
        ];
        if self.trend {
            scenarios.push(NoiseTrend);
        }
        scenarios
    }

    pub fn configurations(&self) -> Result<Vec<Config>> {
        ensure!(self.margin_ppm <= PPM, "margin exceeds 1,000,000 ppm");
        ensure!(
            self.noise_min_dew <= self.noise_max_dew,
            "inverted noise size range"
        );
        ensure!(
            self.wallet_dew >= self.opening_dew,
            "wallet cannot open a season"
        );
        for amount in [
            self.opening_dew,
            self.noise_min_dew,
            self.trend_dew,
            self.informed_max_dew,
        ] {
            ensure!(amount >= MIN_TRADE, "trade smaller than domain MIN_TRADE");
        }
        let config = |window, multiplier, fee| {
            Config::new(window, multiplier, fee, self.seed_dew).map_err(|e| anyhow!("{e:?}"))
        };
        if !self.sweep {
            return Ok(vec![config(
                self.rate_window,
                self.strike_mul_ppm,
                self.fee_ppm,
            )?]);
        }
        let mut configs = Vec::new();
        for window in [120, 300, 600, 1200] {
            for multiplier in [
                500_000, 600_000, 700_000, 800_000, 900_000, 1_000_000, 1_150_000,
            ] {
                for fee in [10_000, 20_000, 30_000] {
                    configs.push(config(window, multiplier, fee)?);
                }
            }
        }
        Ok(configs)
    }
}
