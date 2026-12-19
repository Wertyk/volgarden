//! Integer-only market logic. The caller authenticates accounts and
//! supplies chain and oracle times in whole seconds.
#![no_std]
#![forbid(unsafe_code)]

mod math;
mod meter;
mod season;
mod state;
mod trade;

pub use math::{payout, payout_ppm};
pub use season::BellAction;
pub use state::*;
pub use trade::Quote;

pub const DEW_DECIMALS: u8 = 6;
pub const SHARE: u64 = 1_000_000;
pub const PPM: u64 = 1_000_000;
pub const TRADE_SECONDS: u64 = 90;
pub const SEASON_SECONDS: u64 = 120;
pub const FEE_PPM: u32 = 10_000;
pub const SEED_MAX: u64 = 5_000 * SHARE;
pub const MIN_INITIAL_TREASURY: u64 = 100_000 * SHARE;
pub const SEED_MIN: u64 = 100 * SHARE;
pub const GRANT: u64 = 1_000 * SHARE;
pub const MIN_TRADE: u64 = SHARE / 100;
pub const RETURN_SCALE: u64 = 1_000_000_000;
pub const RETURN_CAP: u64 = 20_000_000;
pub const STRIKE_MIN: u64 = 1_000_000;
pub const STRIKE_MAX: u64 = 4_000_000_000_000_000;
pub const RATE_WINDOW: u32 = 600;
pub const STRIKE_MUL_PPM: u64 = PPM;
pub const WARMUP_SECONDS: u32 = 300;
pub const MIN_COVERED_SECONDS: u8 = 100;
pub const MAX_CLOCK_SKEW: u64 = 2;
pub const MAX_PRICE_AGE: u64 = 5;
pub const BELL_RETRY: u64 = 15;
pub const BELL_TIMEOUT: u64 = 600;
pub const RESULT_SLOTS: usize = 32;

/// Stable discriminants for program errors. Append new codes at the end.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MarketError {
    Overflow = 1,
    InvalidRateWindow = 2,
    InvalidStrikeMultiplier = 3,
    InvalidFee = 4,
    InvalidSeedMax = 5,
    InvalidSide = 6,
    InvalidPhase = 7,
    InvalidVoidFlag = 8,
    WarmingUp = 9,
    NoPrice = 10,
    StalePrice = 11,
    SeedTooSmall = 12,
    SlotOccupied = 13,
    TradingClosed = 14,
    ZeroAmount = 15,
    TradeTooSmall = 16,
    InsufficientBalance = 17,
    InsufficientShares = 18,
    Slippage = 19,
    NoPosition = 20,
    WrongSeason = 21,
    SeasonActive = 22,
    ResultMissing = 23,
    NoSeason = 24,
    BellTooEarly = 25,
    RetryTooEarly = 26,
    NotDrawing = 27,
    BellNotExpired = 28,
    BellExpired = 29,
    InvalidStrike = 30,
    InvalidPayout = 31,
    InvalidReserves = 32,
    InvalidPositionCount = 33,
    InsufficientEscrow = 34,
    InvalidCheckpoint = 35,
    FeeConsumesTrade = 36,
    AlreadyInitialized = 37,
    TreasuryTooSmall = 38,
}

pub type MarketResult<T> = Result<T, MarketError>;

fn add(a: u64, b: u64) -> MarketResult<u64> {
    a.checked_add(b).ok_or(MarketError::Overflow)
}

fn narrow(value: u128) -> MarketResult<u64> {
    u64::try_from(value).map_err(|_| MarketError::Overflow)
}

pub fn is_fresh(now: i64, published_at: i64) -> bool {
    let limit = if published_at > now {
        MAX_CLOCK_SKEW
    } else {
        MAX_PRICE_AGE
    };
    now.abs_diff(published_at) <= limit
}

fn elapsed(now: i64, since: i64) -> u64 {
    now.max(since).abs_diff(since)
}

#[cfg(test)]
mod tests;
