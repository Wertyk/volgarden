use crate::{
    input::{Feed, HZ},
    options::Options,
    players::{random_side, Players, Scenario},
};
use rand::{rngs::SmallRng, RngExt, SeedableRng};
use volgarden_domain::{
    BellAction, Config, MarketError, MarketResult, MarketState, SEASON_SECONDS, TRADE_SECONDS,
    WARMUP_SECONDS,
};

#[derive(Default)]
pub struct Run {
    pub seasons: Vec<Outcome>,
    pub exhausted_segments: usize,
}

pub struct Outcome {
    pub segment: usize,
    pub storm_ppm: u64,
    pub void: bool,
    pub bell_min_ppm: u64,
    pub bell_max_ppm: u64,
    pub seed: u64,
    pub pool: i128,
    pub informed: i128,
    pub changes: u64,
}

struct Opening {
    treasury: u64,
    informed: u64,
    changes: u64,
    seed: u64,
}

pub fn run(feed: &Feed, config: Config, scenario: Scenario, opts: &Options) -> MarketResult<Run> {
    let mut run = Run::default();
    let mut seeds = SmallRng::seed_from_u64(opts.rng_seed);
    for (segment, tape) in feed.segments.iter().enumerate() {
        let mut schedule = SmallRng::seed_from_u64(seeds.random());
        let mut orders = SmallRng::seed_from_u64(seeds.random());
        let mut market = MarketState::with_config(opts.treasury_dew, config);
        let mut players = Players::new(opts.wallet_dew);
        let mut opening = None;
        let mut next_open = 0;
        #[cfg(test)]
        let vault = total(&market, &mut players);

        for (index, &price) in tape.prices.iter().enumerate() {
            let tick = tape.first_tick + index as u64;
            let now = (tick / HZ) as i64;
            // The first fresh tick of second 300 closes warm-up in the domain.
            // Later seasons can open before their first tick and capture it.
            let warming = market.meter.measured_seconds < WARMUP_SECONDS;
            if warming {
                market.record_tick(now, price)?;
            }
            if tick % HZ == 0
                && opening.is_none()
                && now >= next_open
                && price > 0
                && market.meter.measured_seconds >= WARMUP_SECONDS
            {
                let treasury = market.treasury;
                let side = random_side(&mut schedule);
                let quote = match market.buy(&mut players.opener, now, side, opts.opening_dew, 0) {
                    Ok(quote) => quote,
                    Err(MarketError::StalePrice) => {
                        market.record_tick(now, price)?;
                        continue;
                    }
                    Err(MarketError::SeedTooSmall | MarketError::InsufficientBalance) => {
                        run.exhausted_segments += 1;
                        break;
                    }
                    Err(error) => return Err(error),
                };
                opening = Some(Opening {
                    treasury,
                    informed: players.informed.balance,
                    changes: market.meter.price_changes,
                    seed: treasury - (market.treasury - quote.fee),
                });
                #[cfg(test)]
                assert_eq!(total(&market, &mut players), vault);
            }
            if !warming {
                market.record_tick(now, price)?;
            }
            if tick % HZ != HZ - 1 || opening.is_none() {
                continue;
            }

            players.trade(&mut market, now, scenario, opts, &mut orders)?;
            #[cfg(test)]
            assert_eq!(total(&market, &mut players), vault);
            if now.abs_diff(market.opened_at) + 1 == SEASON_SECONDS {
                let end = now + 1;
                let outcome = settle(
                    &mut market,
                    &mut players,
                    opening.take().unwrap(),
                    segment,
                    end,
                    schedule.random(),
                )?;
                run.seasons.push(outcome);
                next_open = end + schedule.random_range(5..=60);
                #[cfg(test)]
                assert_eq!(total(&market, &mut players), vault);
            }
        }
        // Never invent ticks or settle an unfinished season at EOF or across a gap.
        #[cfg(test)]
        assert_eq!(total(&market, &mut players), vault);
    }
    Ok(run)
}

fn settle(
    market: &mut MarketState,
    players: &mut Players,
    opening: Opening,
    segment: usize,
    end: i64,
    randomness: [u8; 32],
) -> MarketResult<Outcome> {
    let id = market.season_id;
    #[cfg(test)]
    let vault = total(market, players);
    let (result, min, max) = match market.request_bell(end)? {
        BellAction::Voided => {
            let result = *market
                .results
                .iter()
                .find(|r| r.season_id == id)
                .ok_or(MarketError::ResultMissing)?;
            (result, result.storm_ppm, result.storm_ppm)
        }
        BellAction::RequestRandomness => {
            let mut min = u64::MAX;
            let mut max = 0;
            for draw in 0..SEASON_SECONDS - TRADE_SECONDS {
                let mut bytes = [0; 32];
                bytes[..8].copy_from_slice(&draw.to_le_bytes());
                let mut copy = *market;
                let payout = copy.ring(id, bytes)?.storm_ppm;
                min = min.min(payout);
                max = max.max(payout);
            }
            (market.ring(id, randomness)?, min, max)
        }
    };
    #[cfg(test)]
    assert_eq!(total(market, players), vault);
    // Treasury delta at settlement includes fees but excludes harvest dust.
    let pool = i128::from(market.treasury) - i128::from(opening.treasury);
    for player in players.all() {
        if player.has_position() {
            market.harvest(player)?;
        }
    }
    Ok(Outcome {
        segment,
        storm_ppm: result.storm_ppm,
        void: result.is_void()?,
        bell_min_ppm: min,
        bell_max_ppm: max,
        seed: opening.seed,
        pool,
        informed: i128::from(players.informed.balance) - i128::from(opening.informed),
        changes: market.meter.price_changes - opening.changes,
    })
}

#[cfg(test)]
fn total(market: &MarketState, players: &mut Players) -> u128 {
    u128::from(market.treasury)
        + u128::from(market.collateral)
        + market
            .results
            .iter()
            .map(|r| u128::from(r.escrow))
            .sum::<u128>()
        + players
            .all()
            .iter()
            .map(|p| u128::from(p.balance))
            .sum::<u128>()
}
