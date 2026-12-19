use anchor_lang::prelude::*;
use volgarden_domain::{MarketError, MarketResult};

// Preserve the domain discriminant at Anchor offset 6000. The exhaustive
// mapping and const checks make new or renumbered domain errors a build error.
macro_rules! domain_errors {
    ($($name:ident = $code:tt => $message:tt,)*) => {
        #[error_code]
        pub enum GardenError {
            $(#[msg($message)] $name = $code,)*
            #[msg("This operation requires an idle market")]
            MarketBusy = 100,
            #[msg("The crank address or schedule state is invalid")]
            InvalidSchedule = 101,
            #[msg("The last tick was fewer than 100 slots ago")]
            CrankActive = 102,
            #[msg("The destination must be different from the vault")]
            VaultDestination = 103,
            #[msg("This market has reached its limit of ten regular commits")]
            CommitLimit = 104,
            #[msg("Delegate the market before using the rollup")]
            NotDelegated = 105,
        }
        const _: () = {
            $(assert!(MarketError::$name as u32 == GardenError::$name as u32);)*
        };
        pub fn checked<T>(result:MarketResult<T>)->Result<T>{
            result.map_err(|error|match error {
                $(MarketError::$name => error!(GardenError::$name),)*
            })
        }
    };
}

domain_errors! {
    Overflow = 1 => "Arithmetic overflow",
    InvalidRateWindow = 2 => "Rate window must be between 1 and 1800 seconds",
    InvalidStrikeMultiplier = 3 => "Strike multiplier must be positive",
    InvalidFee = 4 => "Fee must be below one million ppm",
    InvalidSeedMax = 5 => "Seed maximum is below the minimum pool seed",
    InvalidSide = 6 => "Side must be Storm (0) or Calm (1)",
    InvalidPhase = 7 => "Unknown market phase",
    InvalidVoidFlag = 8 => "Invalid season void flag",
    WarmingUp = 9 => "The market needs more measured seconds",
    NoPrice = 10 => "No valid price is available",
    StalePrice = 11 => "The last price is stale",
    SeedTooSmall = 12 => "Treasury cannot fund the minimum seed",
    SlotOccupied = 13 => "Harvest the previous occupants of this result slot first",
    TradingClosed = 14 => "Trading is closed for this season",
    ZeroAmount = 15 => "Amount must be positive",
    TradeTooSmall = 16 => "Trade is below the minimum size",
    InsufficientBalance = 17 => "Insufficient player balance",
    InsufficientShares = 18 => "Insufficient shares on this side",
    Slippage = 19 => "Output is below the requested minimum",
    NoPosition = 20 => "The player has no shares",
    WrongSeason = 21 => "The season does not match",
    SeasonActive = 22 => "An active position cannot be harvested or withdrawn",
    ResultMissing = 23 => "Season result is missing",
    NoSeason = 24 => "No season is active",
    BellTooEarly = 25 => "The measurement period has not ended",
    RetryTooEarly = 26 => "Wait before requesting another bell",
    NotDrawing = 27 => "The market is not awaiting randomness",
    BellNotExpired = 28 => "The bell timeout has not elapsed",
    BellExpired = 29 => "The bell timed out and the season can be voided",
    InvalidStrike = 30 => "Strike must be positive",
    InvalidPayout = 31 => "Payout is outside the allowed range",
    InvalidReserves = 32 => "Pool reserves are inconsistent with collateral",
    InvalidPositionCount = 33 => "Open position count is inconsistent",
    InsufficientEscrow = 34 => "Escrow cannot cover the payout",
    InvalidCheckpoint = 35 => "Checkpoint is outside the season",
    FeeConsumesTrade = 36 => "Fee consumes the entire trade",
    AlreadyInitialized = 37 => "Market state has already been initialized",
    TreasuryTooSmall = 38 => "Initial treasury must be at least 100,000 DEW",
}
