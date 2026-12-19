use crate::{MarketError::*, *};
use bytemuck::{Pod, Zeroable};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Side {
    Storm = 0,
    Calm = 1,
}

impl TryFrom<u8> for Side {
    type Error = MarketError;

    fn try_from(value: u8) -> MarketResult<Self> {
        match value {
            0 => Ok(Self::Storm),
            1 => Ok(Self::Calm),
            _ => Err(InvalidSide),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Phase {
    Idle = 0,
    Live = 1,
    Drawing = 2,
}

impl TryFrom<u8> for Phase {
    type Error = MarketError;

    fn try_from(value: u8) -> MarketResult<Self> {
        match value {
            0 => Ok(Self::Idle),
            1 => Ok(Self::Live),
            2 => Ok(Self::Drawing),
            _ => Err(InvalidPhase),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Pod, Zeroable)]
#[repr(C)]
pub struct Config {
    pub strike_mul_ppm: u64,
    pub seed_max: u64,
    pub rate_window: u32,
    pub fee_ppm: u32,
}

impl Config {
    pub fn new(
        rate_window: u32,
        strike_mul_ppm: u64,
        fee_ppm: u32,
        seed_max: u64,
    ) -> MarketResult<Self> {
        // Bound catch-up work even if a feed has been asleep for years.
        if !(1..=1800).contains(&rate_window) {
            return Err(InvalidRateWindow);
        }
        if strike_mul_ppm == 0 {
            return Err(InvalidStrikeMultiplier);
        }
        if u64::from(fee_ppm) >= PPM {
            return Err(InvalidFee);
        }
        if seed_max < SEED_MIN {
            return Err(InvalidSeedMax);
        }
        Ok(Self {
            rate_window,
            strike_mul_ppm,
            fee_ppm,
            seed_max,
        })
    }

    // Pod account data can bypass the constructor.
    pub(crate) fn checked(self) -> MarketResult<Self> {
        Self::new(
            self.rate_window,
            self.strike_mul_ppm,
            self.fee_ppm,
            self.seed_max,
        )
    }
}

impl Default for Config {
    fn default() -> Self {
        Self {
            rate_window: RATE_WINDOW,
            strike_mul_ppm: STRIKE_MUL_PPM,
            fee_ppm: FEE_PPM,
            seed_max: SEED_MAX,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Pod, Zeroable)]
#[repr(C)]
pub struct Meter {
    pub prev_price: i64,
    pub last_tick_at: i64,
    pub samples: u64,
    pub price_changes: u64,
    pub stale_ticks: u64,
    pub rate: u64,
    pub second_sum: u64,
    /// Smoothing denominator, including gap steps, capped at rate_window.
    pub n: u32,
    /// Completed seconds containing at least one fresh tick.
    pub measured_seconds: u32,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Pod, Zeroable)]
#[repr(C)]
pub struct Checkpoint {
    pub price: i64,
    pub sum_sq: u64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Pod, Zeroable)]
#[repr(C)]
pub struct SeasonResult {
    pub season_id: u64,
    pub escrow: u64,
    pub storm_ppm: u64,
    pub v: u64,
    pub k: u64,
    pub open_positions: u32,
    pub bell: u8,
    pub void: u8,
    pub void_reason: u8,
    pub padding: u8,
}

impl SeasonResult {
    pub fn is_void(&self) -> MarketResult<bool> {
        match self.void {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(InvalidVoidFlag),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Pod, Zeroable)]
#[repr(C)]
pub struct MarketState {
    pub treasury: u64,
    pub season_id: u64,
    pub opened_at: i64,
    pub bell_requested_at: i64,
    pub published_at: i64,
    pub last_at: i64,
    pub k: u64,
    pub storm_reserve: u64,
    pub calm_reserve: u64,
    pub collateral: u64,
    pub sum_sq: u64,
    pub config: Config,
    pub meter: Meter,
    pub open_positions: u32,
    pub phase: u8,
    pub covered_seconds: u8,
    /// Length of the prefix with measured or forward-filled checkpoints.
    pub filled: u8,
    /// Opening already closed the last observed second before the next tick.
    pub second_closed: u8,
    pub checkpoints: [Checkpoint; SEASON_SECONDS as usize],
    pub results: [SeasonResult; RESULT_SLOTS],
}

impl MarketState {
    /// Initialize zeroed account data without constructing a market on the stack.
    pub fn init(&mut self, treasury: u64, config: Config) -> MarketResult<()> {
        if bytemuck::bytes_of(self).iter().any(|&byte| byte != 0) {
            return Err(AlreadyInitialized);
        }
        let config = config.checked()?;
        // After initialization there is no refill. Below 10 * SEED_MIN
        // new seasons stop, but outstanding positions remain harvestable.
        if treasury < MIN_INITIAL_TREASURY {
            return Err(TreasuryTooSmall);
        }
        self.set_initial_values(treasury, config);
        Ok(())
    }

    fn set_initial_values(&mut self, treasury: u64, config: Config) {
        self.treasury = treasury;
        self.config = config;
        // The first timestamp can be anywhere in the signed time range.
        self.last_at = i64::MIN;
    }

    /// Host tools and tests only. On chain use `init` on the account.
    #[cfg(not(target_os = "solana"))]
    pub fn new(treasury: u64) -> Self {
        Self::with_config(treasury, Config::default())
    }

    #[cfg(not(target_os = "solana"))]
    pub fn with_config(treasury: u64, config: Config) -> Self {
        let mut market = Self::zeroed();
        market.set_initial_values(treasury, config);
        market
    }

    pub fn phase(&self) -> MarketResult<Phase> {
        self.phase.try_into()
    }
}

pub(crate) fn slot(id: u64) -> usize {
    (id % RESULT_SLOTS as u64) as usize
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Pod, Zeroable)]
#[repr(C)]
pub struct PlayerState {
    pub balance: u64,
    pub season_id: u64,
    pub storm: u64,
    pub calm: u64,
    pub invested: u64,
    pub proceeds: u64,
    pub pnl: i64,
    pub seasons_played: u64,
    pub best_season: i64,
    /// PnL already booked on an earlier full exit in this same season.
    pub realized: i64,
    pub prior_best: i64,
}

impl PlayerState {
    pub fn new(balance: u64) -> Self {
        Self {
            balance,
            ..Self::default()
        }
    }

    pub fn has_position(&self) -> bool {
        self.storm != 0 || self.calm != 0
    }

    pub(crate) fn enter(&mut self, season_id: u64) -> MarketResult<()> {
        if self.season_id != season_id {
            self.season_id = season_id;
            self.invested = 0;
            self.proceeds = 0;
            self.realized = 0;
            self.prior_best = self.best_season;
            self.seasons_played = add(self.seasons_played, 1)?;
        }
        Ok(())
    }

    pub(crate) fn close(&mut self) -> MarketResult<()> {
        let profit = i128::from(self.proceeds) - i128::from(self.invested);
        let total = i128::from(self.pnl) + profit - i128::from(self.realized);
        self.pnl = total.try_into().map_err(|_| Overflow)?;
        self.realized = profit.try_into().map_err(|_| Overflow)?;
        self.best_season = if self.seasons_played == 1 {
            self.realized
        } else {
            self.prior_best.max(self.realized)
        };
        Ok(())
    }
}

const _: () = {
    use core::mem::{align_of, size_of};
    assert!(size_of::<Config>() == 24);
    assert!(size_of::<Meter>() == 64);
    assert!(size_of::<Checkpoint>() == 16);
    assert!(size_of::<SeasonResult>() == 48);
    assert!(size_of::<MarketState>() == 3640);
    assert!(size_of::<PlayerState>() == 88);
    assert!(align_of::<MarketState>() == 8);
    assert!(align_of::<PlayerState>() == 8);
};
