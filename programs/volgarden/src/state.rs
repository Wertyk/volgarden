use anchor_lang::prelude::*;
use volgarden_domain as domain;

// Anchor cannot derive IdlBuild for foreign types. Keep the public field names,
// including explicit padding, and prove each cast on both the host and SBF.
macro_rules! mirror {
    ($name:ident { $($field:ident: $ty:tt,)* }) => {
        #[zero_copy]
        pub struct $name { $(pub $field: $ty,)* }

        const _: () = {
            use core::mem::{align_of, offset_of, size_of};
            assert!(size_of::<$name>() == size_of::<domain::$name>());
            assert!(align_of::<$name>() == align_of::<domain::$name>());
            $(assert!(offset_of!($name, $field) == offset_of!(domain::$name, $field));)*
        };
    };
}

mirror! { Config {
    strike_mul_ppm: u64,
    seed_max: u64,
    rate_window: u32,
    fee_ppm: u32,
} }

mirror! { Meter {
    prev_price: i64,
    last_tick_at: i64,
    samples: u64,
    price_changes: u64,
    stale_ticks: u64,
    rate: u64,
    second_sum: u64,
    n: u32,
    measured_seconds: u32,
} }

mirror! { Checkpoint {
    price: i64,
    sum_sq: u64,
} }

mirror! { SeasonResult {
    season_id: u64,
    escrow: u64,
    storm_ppm: u64,
    v: u64,
    k: u64,
    open_positions: u32,
    bell: u8,
    void: u8,
    void_reason: u8,
    padding: u8,
} }

mirror! { MarketState {
    treasury: u64,
    season_id: u64,
    opened_at: i64,
    bell_requested_at: i64,
    published_at: i64,
    last_at: i64,
    k: u64,
    storm_reserve: u64,
    calm_reserve: u64,
    collateral: u64,
    sum_sq: u64,
    config: Config,
    meter: Meter,
    open_positions: u32,
    phase: u8,
    covered_seconds: u8,
    filled: u8,
    second_closed: u8,
    checkpoints: [Checkpoint; 120],
    results: [SeasonResult; 32],
} }

mirror! { PlayerState {
    balance: u64,
    season_id: u64,
    storm: u64,
    calm: u64,
    invested: u64,
    proceeds: u64,
    pnl: i64,
    seasons_played: u64,
    best_season: i64,
    realized: i64,
    prior_best: i64,
} }

#[account(zero_copy)]
pub struct Market {
    pub admin: Pubkey,
    pub feed: Pubkey,
    pub crank: Pubkey,
    pub last_tick_slot: u64,
    pub crank_sequence: u64,
    pub season_samples: u64,
    pub bell_attempt: u64,
    pub mint: Pubkey,
    pub bump: u8,
    pub mint_bump: u8,
    pub authority_bump: u8,
    pub delegated: u8,
    pub market_commits: u8,
    pub padding: [u8; 3],
    pub state: MarketState,
}

#[account(zero_copy)]
pub struct Player {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub bump: u8,
    pub padding: [u8; 7],
    pub state: PlayerState,
}

impl Market {
    pub const SPACE: usize = 8 + size_of::<Self>();
    pub fn domain(&mut self) -> &mut domain::MarketState {
        bytemuck::cast_mut(&mut self.state)
    }
}

impl Player {
    pub const SPACE: usize = 8 + size_of::<Self>();
    pub fn domain(&mut self) -> &mut domain::PlayerState {
        bytemuck::cast_mut(&mut self.state)
    }
}

const _: () = assert!(Market::SPACE < 10_240);
