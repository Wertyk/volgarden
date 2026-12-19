use crate::options::Options;
use rand::{rngs::SmallRng, RngExt};
use volgarden_domain::{
    payout, payout_ppm, MarketError, MarketResult, MarketState, PlayerState, Side, MIN_TRADE,
    SEASON_SECONDS, TRADE_SECONDS,
};

#[derive(Clone, Copy, Debug)]
pub enum Scenario {
    Noise,
    NoiseInformed,
    Informed,
    InformedLast10,
    InformedFirst,
    NoiseTrend,
}

impl Scenario {
    pub fn name(self) -> &'static str {
        match self {
            Self::Noise => "noise",
            Self::NoiseInformed => "noise+informed",
            Self::Informed => "informed",
            Self::InformedLast10 => "informed-last-10s",
            Self::InformedFirst => "informed-first-second",
            Self::NoiseTrend => "noise+trend",
        }
    }
}

pub struct Players {
    pub opener: PlayerState,
    pub informed: PlayerState,
    noise: PlayerState,
    trend: PlayerState,
}

impl Players {
    pub fn new(balance: u64) -> Self {
        Self {
            opener: PlayerState::new(balance),
            informed: PlayerState::new(balance),
            noise: PlayerState::new(balance),
            trend: PlayerState::new(balance),
        }
    }

    pub fn all(&mut self) -> [&mut PlayerState; 4] {
        [
            &mut self.opener,
            &mut self.noise,
            &mut self.informed,
            &mut self.trend,
        ]
    }

    pub fn trade(
        &mut self,
        market: &mut MarketState,
        now: i64,
        scenario: Scenario,
        opts: &Options,
        rng: &mut SmallRng,
    ) -> MarketResult<()> {
        use Scenario::*;
        let second = now.abs_diff(market.opened_at);
        if second >= TRADE_SECONDS {
            return Ok(());
        }
        if matches!(scenario, Noise | NoiseInformed | NoiseTrend) && rng.random_ratio(1, 4) {
            let follow = matches!(scenario, NoiseTrend) && self.trend.balance >= opts.trend_dew;
            let before = if follow {
                Some(
                    market
                        .quote_buy(&self.trend, now, Side::Storm, MIN_TRADE)?
                        .out,
                )
            } else {
                None
            };
            noise(market, &mut self.noise, now, opts, rng)?;
            if let Some(before) = before {
                // Fewer shares for the same order means Storm just got dearer.
                let after = market
                    .quote_buy(&self.trend, now, Side::Storm, MIN_TRADE)?
                    .out;
                if after != before {
                    let side = if after < before {
                        Side::Storm
                    } else {
                        Side::Calm
                    };
                    market.buy(&mut self.trend, now, side, opts.trend_dew, 0)?;
                }
            }
        }
        let active = match scenario {
            NoiseInformed | Informed => true,
            InformedLast10 => second >= TRADE_SECONDS - 10,
            InformedFirst => second == 0,
            _ => false,
        };
        if active {
            informed(market, &mut self.informed, now, second + 1, opts)?;
        }
        Ok(())
    }
}

pub fn random_side(rng: &mut SmallRng) -> Side {
    if rng.random() {
        Side::Storm
    } else {
        Side::Calm
    }
}

fn noise(
    market: &mut MarketState,
    player: &mut PlayerState,
    now: i64,
    opts: &Options,
    rng: &mut SmallRng,
) -> MarketResult<()> {
    let side = random_side(rng);
    let amount = rng.random_range(opts.noise_min_dew..=opts.noise_max_dew);
    let held = match side {
        Side::Storm => player.storm,
        Side::Calm => player.calm,
    };
    if rng.random_ratio(1, 4) && held > 0 {
        match market.sell(player, now, side, held, 0) {
            Ok(_) | Err(MarketError::TradeTooSmall) => {}
            Err(e) => return Err(e),
        }
    } else if player.balance >= amount {
        market.buy(player, now, side, amount, 0)?;
    }
    Ok(())
}

// The player's forecast, evaluated after the last tick of this trading second.
// Give the on-chain background 60 seconds of prior weight. Project to the
// midpoint of the possible measurement lengths, using half-second units.
fn forecast(market: &MarketState, elapsed: u64) -> MarketResult<(u64, u64)> {
    let prior = 60_u128;
    let observed = u128::from(market.sum_sq);
    let elapsed = u128::from(elapsed);
    let future_rate = (observed + prior * u128::from(market.meter.rate)) / (elapsed + prior);
    let horizon = u128::from(TRADE_SECONDS + 1 + SEASON_SECONDS);
    let predicted = (2 * observed + (horizon - 2 * elapsed) * future_rate) / horizon;
    payout_ppm(
        predicted.try_into().map_err(|_| MarketError::Overflow)?,
        market.k,
    )
}

fn informed(
    market: &mut MarketState,
    player: &mut PlayerState,
    now: i64,
    elapsed: u64,
    opts: &Options,
) -> MarketResult<()> {
    let cap = opts.informed_max_dew.min(player.balance);
    if cap < MIN_TRADE {
        return Ok(());
    }
    let (storm, calm) = forecast(market, elapsed)?;
    for (side, fair) in [(Side::Storm, storm), (Side::Calm, calm)] {
        let shares = |amount| market.quote_buy(player, now, side, amount).map(|q| q.out);
        // Prices here are executable. Gross cost already includes the domain fee.
        let probe = shares(MIN_TRADE)?;
        if payout(probe, 0, fair.saturating_sub(opts.margin_ppm))? <= MIN_TRADE {
            continue;
        }

        // Find the last increment worth buying at the forecast value. Finite
        // differences of public quotes avoid a second implementation of the AMM.
        let mut lo = MIN_TRADE;
        let mut hi = cap;
        while hi - lo > MIN_TRADE {
            let mid = lo + (hi - lo - MIN_TRADE) / 2;
            let extra = shares(mid + MIN_TRADE)? - shares(mid)?;
            if payout(extra, 0, fair)? > MIN_TRADE {
                lo = mid + MIN_TRADE;
            } else {
                hi = mid;
            }
        }
        if payout(shares(lo)?, 0, fair)? > lo {
            market.buy(player, now, side, lo, 0)?;
        }
        break;
    }
    Ok(())
}
