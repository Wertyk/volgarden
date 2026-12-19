use crate::{
    errors::{checked, GardenError},
    events::{Harvested, SeasonOpened, Traded},
    state::{Market, Player},
};
use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::{
    anchor::commit,
    ephem::{FoldableIntentBuilder, MagicIntentBundleBuilder},
};
use volgarden_domain::{Config, Phase, PlayerState, Side};

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin)]
    pub market: AccountLoader<'info, Market>,
}

pub fn configure(
    ctx: Context<SetConfig>,
    rate_window: u32,
    strike_mul_ppm: u64,
    fee_ppm: u32,
    seed_max: u64,
) -> Result<()> {
    let mut m = ctx.accounts.market.load_mut()?;
    require!(m.delegated == 1, GardenError::NotDelegated);
    let state = m.domain();
    require!(
        checked(state.phase())? == Phase::Idle,
        GardenError::MarketBusy
    );
    state.config = checked(Config::new(rate_window, strike_mul_ppm, fee_ppm, seed_max))?;
    Ok(())
}

#[derive(Accounts)]
pub struct Trade<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub market: AccountLoader<'info, Market>,
    #[account(
        mut,
        has_one = owner,
        has_one = market,
        seeds = [b"player", market.key().as_ref(), owner.key().as_ref()],
        bump = player.load()?.bump
    )]
    pub player: AccountLoader<'info, Player>,
}

pub fn trade(ctx: Context<Trade>, side: u8, input: u64, min_out: u64, buy: bool) -> Result<()> {
    let a = ctx.accounts;
    let mut m = a.market.load_mut()?;
    let mut player = a.player.load_mut()?;
    let owner = player.owner;
    let before = *player.domain();
    let season = m.state.season_id;
    let now = Clock::get()?.unix_timestamp;
    let selected = checked(Side::try_from(side))?;
    let quote = checked(if buy {
        m.domain()
            .buy(player.domain(), now, selected, input, min_out)
    } else {
        m.domain()
            .sell(player.domain(), now, selected, input, min_out)
    })?;
    if let Some(payout) = quote.harvested {
        harvested(player.market, owner, &before, payout, m.state.last_at);
    }
    if m.state.season_id != season {
        m.bell_attempt = 0;
        m.season_samples = 0;
        let s = &m.state;
        // Report the pre-trade collateral by undoing just the first deposit.
        // The domain has already chosen the seed and charged the fee.
        let deposit = input
            .checked_sub(quote.fee)
            .ok_or(GardenError::InvalidFee)?;
        let seed = s
            .collateral
            .checked_sub(deposit)
            .ok_or(GardenError::InvalidReserves)?;
        emit!(SeasonOpened {
            market: player.market,
            season_id: s.season_id,
            at: s.last_at,
            opened_at: s.opened_at,
            published_at: s.published_at,
            last_tick_at: s.meter.last_tick_at,
            measured_seconds: s.meter.measured_seconds,
            rate_window: s.config.rate_window,
            previous_price: s.meter.prev_price,
            k: s.k,
            rate: quote.rate,
            seed,
            strike_mul_ppm: s.config.strike_mul_ppm,
            fee_ppm: s.config.fee_ppm,
        });
    }
    let (amount, shares) = if buy {
        (input, quote.out)
    } else {
        (quote.out, input)
    };
    emit!(Traded {
        market: player.market,
        at: m.state.last_at,
        season_id: m.state.season_id,
        owner,
        side,
        buy,
        amount,
        shares,
        fee: quote.fee,
        storm_reserve: m.state.storm_reserve,
        calm_reserve: m.state.calm_reserve
    });
    Ok(())
}

#[derive(Accounts)]
pub struct Harvest<'info> {
    #[account(mut)]
    pub market: AccountLoader<'info, Market>,
    #[account(mut, has_one = market)]
    pub player: AccountLoader<'info, Player>,
}

pub fn collect(ctx: Context<Harvest>) -> Result<()> {
    let mut m = ctx.accounts.market.load_mut()?;
    let mut player = ctx.accounts.player.load_mut()?;
    harvest_position(&mut m, &mut player)
}

fn harvest_position(m: &mut Market, player: &mut Player) -> Result<()> {
    let before = *player.domain();
    let payout = checked(m.domain().harvest(player.domain()))?;
    m.state.last_at = Clock::get()?.unix_timestamp.max(m.state.last_at);
    harvested(
        player.market,
        player.owner,
        &before,
        payout,
        m.state.last_at,
    );
    Ok(())
}

fn harvested(market: Pubkey, owner: Pubkey, before: &PlayerState, payout: u64, at: i64) {
    emit!(Harvested {
        market,
        at,
        season_id: before.season_id,
        owner,
        storm: before.storm,
        calm: before.calm,
        payout
    });
}

#[commit]
#[derive(Accounts)]
pub struct Exit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub market: AccountLoader<'info, Market>,
    #[account(
        mut,
        has_one = owner,
        has_one = market,
        seeds = [b"player", market.key().as_ref(), owner.key().as_ref()],
        bump = player.load()?.bump
    )]
    pub player: AccountLoader<'info, Player>,
}

pub fn undelegate(ctx: Context<Exit>) -> Result<()> {
    let a = ctx.accounts;
    {
        let mut player = a.player.load_mut()?;
        if player.domain().has_position() {
            let mut m = a.market.load_mut()?;
            harvest_position(&mut m, &mut player)?;
        }
    }
    MagicIntentBundleBuilder::new(
        a.owner.to_account_info(),
        a.magic_context.to_account_info(),
        a.magic_program.to_account_info(),
    )
    .commit_and_undelegate(&[a.player.to_account_info()])
    .build_and_invoke()?;
    Ok(())
}

#[commit]
#[derive(Accounts)]
pub struct CommitMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin)]
    pub market: AccountLoader<'info, Market>,
}

pub fn commit_state(ctx: Context<CommitMarket>) -> Result<()> {
    let a = ctx.accounts;
    {
        let mut m = a.market.load_mut()?;
        require!(m.market_commits < 10, GardenError::CommitLimit);
        m.market_commits += 1;
    }
    MagicIntentBundleBuilder::new(
        a.admin.to_account_info(),
        a.magic_context.to_account_info(),
        a.magic_program.to_account_info(),
    )
    .commit(&[a.market.to_account_info()])
    .build_and_invoke()?;
    Ok(())
}
