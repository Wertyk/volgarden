use crate::{errors::GardenError, events::Ticked, instruction, state::Market, ID};
use anchor_lang::{prelude::*, solana_program::sysvar::SysvarId};
use ephemeral_rollups_sdk::{
    crank::hydra::{ephemeral as crank, find_ephemeral_crank_pda, require_hydra_crank, CreateArgs},
    magic_accounts::rent,
};
use hydra_api::{
    instruction::{ephemeral as hydra, SchedMeta, ScheduledIx},
    state::{crank_account_size, region_len_for},
};
use volgarden_domain::{Phase, MAX_PRICE_AGE, SEASON_SECONDS};

const ORACLE: Pubkey = pubkey!("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");
const INTERVAL: u64 = 10;
const MAX_CLOCK_SKEW: u64 = 2;
const TICK_ACCOUNTS: usize = 3;

pub(super) fn crank_funding() -> Result<u64> {
    let size = crank_account_size(region_len_for(
        TICK_ACCOUNTS,
        instruction::Tick::DISCRIMINATOR.len(),
    ));
    rent(size as u32)
        .checked_mul(5)
        .ok_or_else(|| error!(GardenError::Overflow))
}

#[derive(Accounts)]
pub struct ManageTick<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin)]
    pub market: AccountLoader<'info, Market>,
    /// CHECK: Derived from this market and its sequence or matched against its stored crank.
    #[account(mut)]
    pub crank: UncheckedAccount<'info>,
    /// CHECK: Fixed by Hydra's ephemeral CPI builder.
    #[account(mut, address = hydra::EPHEMERAL_VAULT_ID)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: Hydra invokes Magic internally.
    #[account(address = hydra::MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: Hydra CPI target.
    #[account(address = hydra::PROGRAM_ID)]
    pub hydra_program: UncheckedAccount<'info>,
}

pub fn schedule(ctx: Context<ManageTick>) -> Result<()> {
    let a = ctx.accounts;
    let m = a.market.load()?;
    require!(m.crank == Pubkey::default(), GardenError::InvalidSchedule);
    let mut seed = [0; 32];
    seed[..8].copy_from_slice(&m.crank_sequence.to_le_bytes());
    let authority = a.market.key().to_bytes();
    let (expected, _) = find_ephemeral_crank_pda(&authority, &seed);
    require_keys_eq!(expected, a.crank.key());
    let start_slot = Clock::get()?
        .slot
        .checked_add(INTERVAL)
        .ok_or(GardenError::Overflow)?;
    let (admin, feed, bump) = (m.admin, m.feed, m.bump);
    drop(m);
    let metas: [SchedMeta; TICK_ACCOUNTS] = [
        SchedMeta::writable(authority),
        SchedMeta::readonly(feed.to_bytes()),
        SchedMeta::readonly(Instructions::id().to_bytes()),
    ];
    crank::create(
        &a.market.to_account_info(),
        &a.crank,
        &a.vault,
        &a.magic_program,
        &CreateArgs {
            seed,
            authority,
            start_slot,
            interval_slots: INTERVAL,
            remaining: 0,
            priority_tip: 0,
            cu_limit: 0,
            scheduled: &[ScheduledIx {
                program_id: ID.to_bytes(),
                metas: &metas,
                data: instruction::Tick::DISCRIMINATOR,
            }],
        },
        &[&[b"market", admin.as_ref(), feed.as_ref(), &[bump]]],
    )?;
    a.market.load_mut()?.crank = a.crank.key();
    Ok(())
}

pub fn cancel(ctx: Context<ManageTick>) -> Result<()> {
    let a = ctx.accounts;
    let m = a.market.load()?;
    require!(
        m.crank != Pubkey::default() && m.crank == a.crank.key(),
        GardenError::InvalidSchedule
    );
    let (admin, feed, bump) = (m.admin, m.feed, m.bump);
    drop(m);
    if !a.crank.data_is_empty() && a.crank.lamports() != 0 {
        let sponsor = a.market.to_account_info();
        crank::cancel(
            &sponsor,
            &a.crank,
            &sponsor,
            &a.vault,
            &a.magic_program,
            &[&[b"market", admin.as_ref(), feed.as_ref(), &[bump]]],
        )?;
    }
    let mut m = a.market.load_mut()?;
    m.crank = Pubkey::default();
    m.crank_sequence = m
        .crank_sequence
        .checked_add(1)
        .ok_or(GardenError::Overflow)?;
    Ok(())
}

#[derive(Accounts)]
pub struct Tick<'info> {
    #[account(mut)]
    pub market: AccountLoader<'info, Market>,
    /// CHECK: Check address and owner after crank authentication so a bad feed cannot stop Hydra.
    pub feed: UncheckedAccount<'info>,
    /// CHECK: Verified by require_hydra_crank.
    #[account(address = Instructions::id())]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct TickFallback<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin, has_one = feed)]
    pub market: AccountLoader<'info, Market>,
    /// CHECK: Same trusted oracle as the scheduled instruction.
    #[account(owner = ORACLE)]
    pub feed: UncheckedAccount<'info>,
}

pub fn scheduled(ctx: Context<Tick>) -> Result<()> {
    let a = ctx.accounts;
    let mut m = a.market.load_mut()?;
    require_hydra_crank(&a.instructions_sysvar, &m.crank, 0)?;
    match Clock::get() {
        Ok(clock) => observe(a.market.key(), &mut m, &a.feed, &clock),
        Err(_) => msg!("Tick skipped: clock unavailable"),
    }
    Ok(())
}

pub fn fallback(ctx: Context<TickFallback>) -> Result<()> {
    let a = ctx.accounts;
    let mut m = a.market.load_mut()?;
    require!(m.delegated == 1, GardenError::NotDelegated);
    let clock = Clock::get()?;
    require!(
        clock.slot.saturating_sub(m.last_tick_slot) > 100,
        GardenError::CrankActive
    );
    observe(a.market.key(), &mut m, &a.feed, &clock);
    Ok(())
}

// MagicBlock PriceUpdateV3. Both timestamps use whole seconds.
fn fresh_price(now: i64, data: &[u8]) -> Option<(i64, i64)> {
    let price = i64::from_le_bytes(data.get(73..81)?.try_into().ok()?);
    let published = i64::from_le_bytes(data.get(93..101)?.try_into().ok()?);
    let limit = if published > now {
        MAX_CLOCK_SKEW
    } else {
        MAX_PRICE_AGE
    };
    (price > 0 && now.abs_diff(published) <= limit).then_some((price, published))
}

fn observe(market: Pubkey, m: &mut Market, feed: &AccountInfo, clock: &Clock) {
    m.last_tick_slot = clock.slot;
    let now = clock.unix_timestamp.max(m.state.last_at);
    let sample = if *feed.key == m.feed && *feed.owner == ORACLE {
        feed.try_borrow_data()
            .ok()
            .and_then(|data| fresh_price(now, &data))
    } else {
        None
    };
    let Some((price, publish_time)) = sample else {
        if m.domain().record_stale_tick().is_err() {
            msg!("Stale tick counter overflow");
        }
        return;
    };
    if let Err(error) = m.domain().record_tick(now, price) {
        msg!("Tick rejected by domain: {}", error as u32);
        return;
    }
    let second = now.abs_diff(m.state.opened_at);
    if m.state.phase == Phase::Live as u8 && second < SEASON_SECONDS {
        // Bounded by the domain meter's checked lifetime sample counter.
        m.season_samples += 1;
        emit!(Ticked {
            market,
            season_id: m.state.season_id,
            sample: m.season_samples,
            second: second as u8,
            price,
            publish_time,
            sum_sq: m.state.sum_sq
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn price_freshness_and_clock_skew() {
        let mut data = [0; 101];
        data[93..].copy_from_slice(&100i64.to_le_bytes());
        for price in [0i64, -1, 123] {
            data[73..81].copy_from_slice(&price.to_le_bytes());
            assert_eq!(fresh_price(105, &data), (price > 0).then_some((price, 100)));
        }
        assert_eq!(fresh_price(99, &data), Some((123, 100)));
        assert_eq!(fresh_price(98, &data), Some((123, 100)));
        assert_eq!(fresh_price(97, &data), None);
        assert_eq!(fresh_price(106, &data), None);
        assert_eq!(fresh_price(100, &data[..100]), None);
    }
}
