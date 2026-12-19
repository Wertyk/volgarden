use anchor_lang::prelude::*;

#[account]
#[derive(Default, InitSpace)]
pub struct Probe {
    pub admin: Pubkey,
    pub feed: Pubkey,
    pub crank: Pubkey,
    pub ticks: u64,
    pub stale_ticks: u64,
    pub last_price: i64,
    pub last_publish_time: i64,
    pub first_tick_slot: u64,
    pub last_tick_slot: u64,
    pub first_tick_time: i64,
    pub last_tick_time: i64,
    pub max_slot_gap: u64,
    pub price_changes: u64,
    pub vrf_status: VrfStatus,
    pub request_slot: u64,
    pub fulfil_slot: u64,
    pub randomness: [u8; 32],
    pub request_time: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, PartialEq, Eq, InitSpace)]
pub enum VrfStatus {
    #[default]
    Idle,
    Pending,
    Fulfilled,
}

#[account]
#[derive(InitSpace)]
pub struct Guest {
    pub owner: Pubkey,
    pub counter: u64,
}

#[error_code]
pub enum ProbeError {
    #[msg("Invalid interval or crank state")]
    InvalidSchedule,
    #[msg("Randomness request still active")]
    Pending,
    #[msg("Unexpected randomness callback")]
    UnexpectedCallback,
}

// MagicBlock PriceUpdateV3, WIF/USD. Timestamps use whole seconds.
fn fresh_price(now: i64, data: &[u8]) -> Option<(i64, i64)> {
    let price = i64::from_le_bytes(data.get(73..81)?.try_into().ok()?);
    let published = i64::from_le_bytes(data.get(93..101)?.try_into().ok()?);
    let age = now.checked_sub(published)?;
    (price > 0 && (0..=5).contains(&age)).then_some((price, published))
}

impl Probe {
    pub fn observe(&mut self, slot: u64, now: i64, data: &[u8]) -> Result<()> {
        if self.ticks == 0 {
            self.first_tick_slot = slot;
            self.first_tick_time = now;
        } else {
            let gap = slot
                .checked_sub(self.last_tick_slot)
                .ok_or(ProgramError::ArithmeticOverflow)?;
            self.max_slot_gap = self.max_slot_gap.max(gap);
        }
        self.last_tick_slot = slot;
        self.last_tick_time = now;
        self.ticks = increment(self.ticks)?;
        if let Some((price, published)) = fresh_price(now, data) {
            if self.last_price != 0 && self.last_price != price {
                self.price_changes = increment(self.price_changes)?;
            }
            self.last_price = price;
            self.last_publish_time = published;
        } else {
            self.stale_ticks = increment(self.stale_ticks)?;
        }
        Ok(())
    }
}

pub fn increment(value: u64) -> Result<u64> {
    Ok(value
        .checked_add(1)
        .ok_or(ProgramError::ArithmeticOverflow)?)
}
