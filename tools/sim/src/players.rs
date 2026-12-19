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

        let profit =
            |amount| Ok(i128::from(payout(shares(amount)?, 0, fair)?) - i128::from(amount));
        let order = best_order(cap, profit)?;
        if profit(order)? > 0 {
            market.buy(player, now, side, order, 0)?;
        }
        break;
    }
    Ok(())
}

// Compare total net values on the MIN_TRADE grid. Adjacent marginal
// quotes can alternate by a base unit due to fee and share rounding.
// Narrow large searches using separated quotes, then scan the whole tail.
fn best_order(cap: u64, profit: impl Fn(u64) -> MarketResult<i128>) -> MarketResult<u64> {
    let last = cap / MIN_TRADE;
    let (mut lo, mut hi) = (1, last);
    while hi - lo > 24 {
        let third = (hi - lo) / 3;
        let (left, right) = (lo + third, hi - third);
        if profit(left * MIN_TRADE)? < profit(right * MIN_TRADE)? {
            lo = left;
        } else {
            hi = right;
        }
    }
    let mut best = MIN_TRADE;
    let mut value = profit(best)?;
    // Include both the last whole increment and a possible partial increment.
    for amount in (lo..=hi)
        .map(|i| i * MIN_TRADE)
        .chain([last * MIN_TRADE, cap])
    {
        let candidate = profit(amount)?;
        if candidate > value {
            best = amount;
            value = candidate;
        }
    }
    Ok(best)
}

#[test]
fn search_matches_grid_quotes_on_both_sides_of_the_optimum() {
    use volgarden_domain::{Config, GRANT, PPM, SEED_MIN};
    for fee in [0, 10_000, 30_000] {
        let config = Config::new(600, PPM, fee, SEED_MIN).unwrap();
        let mut m = MarketState::with_config(100_000 * GRANT, config);
        for t in -300..=0 {
            m.record_tick(t, 100).unwrap();
        }
        let mut player = PlayerState::new(GRANT);
        m.buy(&mut player, 0, Side::Storm, MIN_TRADE, 0).unwrap();
        for side in [Side::Storm, Side::Calm] {
            for fair in [500_300, 502_400, 507_000, 516_000, 520_000, 540_000] {
                for cap in [
                    MIN_TRADE,
                    65 * MIN_TRADE + 333,
                    237 * MIN_TRADE,
                    400 * MIN_TRADE - 7,
                ] {
                    let profit = |amount| {
                        let shares = m.quote_buy(&player, 0, side, amount)?.out;
                        Ok(i128::from(payout(shares, 0, fair)?) - i128::from(amount))
                    };
                    let best = (MIN_TRADE..=cap)
                        .step_by(MIN_TRADE as usize)
                        .chain([cap])
                        .map(|a| profit(a).unwrap())
                        .max()
                        .unwrap();
                    let order = best_order(cap, profit).unwrap();
                    assert_eq!(profit(order).unwrap(), best, "{side:?} {fair} {fee} {cap}");
                }
            }
        }
    }
}
