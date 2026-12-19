use anchor_lang::prelude::*;

#[event]
pub struct SeasonOpened {
    pub market: Pubkey,
    pub at: i64,
    pub season_id: u64,
    pub opened_at: i64,
    pub previous_price: i64,
    pub published_at: i64,
    pub measured_seconds: u32,
    pub rate_window: u32,
    pub k: u64,
    pub rate: u64,
    pub seed: u64,
    pub strike_mul_ppm: u64,
    pub fee_ppm: u32,
    pub last_tick_at: i64,
}

#[event]
pub struct Ticked {
    pub market: Pubkey,
    pub at: i64,
    pub season_id: u64,
    pub sample: u64,
    pub second: u8,
    pub price: i64,
    pub publish_time: i64,
    pub sum_sq: u64,
}

#[event]
pub struct Traded {
    pub market: Pubkey,
    pub at: i64,
    pub season_id: u64,
    pub owner: Pubkey,
    pub side: u8,
    pub buy: bool,
    /// DEW spent on a buy or net DEW received on a sale.
    pub amount: u64,
    pub shares: u64,
    pub fee: u64,
    pub storm_reserve: u64,
    pub calm_reserve: u64,
}

#[event]
pub struct BellRequested {
    pub market: Pubkey,
    pub at: i64,
    pub season_id: u64,
    pub attempt: u64,
}

#[event]
pub struct SeasonSettled {
    pub market: Pubkey,
    pub at: i64,
    pub season_id: u64,
    pub randomness: [u8; 32],
    pub bell: u8,
    pub v: u64,
    pub k: u64,
    pub storm_ppm: u64,
    pub void: bool,
    /// 0 for a draw, 1 for insufficient coverage, 2 for deadline expiry.
    pub void_reason: u8,
    pub covered_seconds: u8,
    pub samples: u64,
    pub pool: u64,
    pub escrow: u64,
    pub open_positions: u32,
}

#[event]
pub struct Harvested {
    pub market: Pubkey,
    pub at: i64,
    pub season_id: u64,
    pub owner: Pubkey,
    pub storm: u64,
    pub calm: u64,
    pub payout: u64,
}
