use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::ephemeral;

pub mod errors;
pub mod events;
pub mod instructions;
pub mod state;
use instructions::*;

declare_id!("F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa");

#[ephemeral]
#[program]
pub mod volgarden {
    use super::*;

    pub fn initialize(
        ctx: Context<Initialize>,
        treasury: u64,
        rate_window: u32,
        strike_mul_ppm: u64,
        fee_ppm: u32,
        seed_max: u64,
    ) -> Result<()> {
        base::initialize_market(
            ctx,
            treasury,
            rate_window,
            strike_mul_ppm,
            fee_ppm,
            seed_max,
        )
    }

    pub fn delegate_market(ctx: Context<DelegateMarket>) -> Result<()> {
        base::delegate(ctx)
    }

    pub fn join(ctx: Context<Join>, owner: Pubkey) -> Result<()> {
        base::create_player(ctx, owner)
    }

    pub fn rejoin(ctx: Context<Rejoin>) -> Result<()> {
        base::redelegate(ctx)
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        base::transfer_dew(ctx, amount)
    }

    pub fn set_config(
        ctx: Context<SetConfig>,
        rate_window: u32,
        strike_mul_ppm: u64,
        fee_ppm: u32,
        seed_max: u64,
    ) -> Result<()> {
        trading::configure(ctx, rate_window, strike_mul_ppm, fee_ppm, seed_max)
    }

    pub fn schedule_tick(ctx: Context<ManageTick>) -> Result<()> {
        ticks::schedule(ctx)
    }

    pub fn cancel_tick(ctx: Context<ManageTick>) -> Result<()> {
        ticks::cancel(ctx)
    }

    pub fn tick(ctx: Context<Tick>) -> Result<()> {
        ticks::scheduled(ctx)
    }

    pub fn tick_fallback(ctx: Context<TickFallback>) -> Result<()> {
        ticks::fallback(ctx)
    }

    pub fn buy(ctx: Context<Trade>, side: u8, amount: u64, min_out: u64) -> Result<()> {
        trading::trade(ctx, side, amount, min_out, true)
    }

    pub fn sell(ctx: Context<Trade>, side: u8, shares: u64, min_out: u64) -> Result<()> {
        trading::trade(ctx, side, shares, min_out, false)
    }

    pub fn ring_bell(ctx: Context<RingBell>) -> Result<()> {
        bell::request(ctx)
    }

    pub fn on_bell(ctx: Context<OnBell>, randomness: [u8; 32], season_id: u64) -> Result<()> {
        bell::callback(ctx, randomness, season_id)
    }

    pub fn void_season(ctx: Context<VoidSeason>) -> Result<()> {
        bell::timeout(ctx)
    }

    pub fn harvest(ctx: Context<Harvest>) -> Result<()> {
        trading::collect(ctx)
    }

    pub fn exit(ctx: Context<Exit>) -> Result<()> {
        trading::undelegate(ctx)
    }

    pub fn commit_market(ctx: Context<CommitMarket>) -> Result<()> {
        trading::commit_state(ctx)
    }
}
