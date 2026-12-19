use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::SysvarId;
use anchor_lang::system_program::{transfer, Transfer};
use ephemeral_rollups_sdk::{
    anchor::ephemeral,
    cpi::DelegateConfig,
    crank::hydra::{ephemeral as crank, find_ephemeral_crank_pda, require_hydra_crank, CreateArgs},
    ephem::MagicIntentBundleBuilder,
    magic_accounts::rent,
};
use hydra_api::{
    instruction::{SchedMeta, ScheduledIx},
    state::{crank_account_size, region_len_for},
};

mod contexts;
mod state;
use contexts::*;
use state::*;
#[cfg(test)]
mod tests;

declare_id!("F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa");

#[ephemeral]
#[program]
pub mod volgarden {
    use super::*;

    pub fn initialize_probe(ctx: Context<InitializeProbe>, feed: Pubkey) -> Result<()> {
        let a = ctx.accounts;
        a.probe.admin = a.admin.key();
        a.probe.feed = feed;
        // The delegated probe pays Hydra's rent on the rollup.
        let size = crank_account_size(region_len_for(
            tick_metas(&a.probe).len(),
            instruction::Tick::DISCRIMINATOR.len(),
        ));
        transfer(
            CpiContext::new(
                a.system_program.key(),
                Transfer {
                    from: a.admin.to_account_info(),
                    to: a.probe.to_account_info(),
                },
            ),
            rent(size as u32),
        )
    }

    pub fn delegate_probe(
        ctx: Context<DelegateProbe>,
        feed: Pubkey,
        validator: Pubkey,
    ) -> Result<()> {
        let a = ctx.accounts;
        let probe = Probe::try_deserialize(&mut &a.probe.try_borrow_data()?[..])?;
        require_keys_eq!(probe.admin, a.admin.key());
        require_keys_eq!(probe.feed, feed);
        a.delegate_probe(&a.admin, &[b"probe", feed.as_ref()], delegation(validator))?;
        Ok(())
    }

    pub fn open_guest(ctx: Context<OpenGuest>, owner: Pubkey, validator: Pubkey) -> Result<()> {
        let a = ctx.accounts;
        Guest { owner, counter: 0 }.try_serialize(&mut &mut a.guest.try_borrow_mut_data()?[..])?;
        a.delegate_guest(&a.payer, &[b"guest", owner.as_ref()], delegation(validator))?;
        Ok(())
    }

    pub fn schedule_tick(ctx: Context<ManageTick>, interval_slots: u64) -> Result<()> {
        let a = ctx.accounts;
        require!(
            interval_slots > 0 && a.probe.crank == Pubkey::default(),
            ProbeError::InvalidSchedule
        );
        let seed = a.probe.feed.to_bytes();
        let (expected, _) = find_ephemeral_crank_pda(&a.probe.key().to_bytes(), &seed);
        require_keys_eq!(expected, a.crank.key());
        let start_slot = Clock::get()?
            .slot
            .checked_add(interval_slots)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        crank::create(
            &a.probe.to_account_info(),
            &a.crank,
            &a.vault,
            &a.magic_program,
            &CreateArgs {
                seed,
                authority: a.probe.key().to_bytes(),
                start_slot,
                interval_slots,
                remaining: 0,
                priority_tip: 0,
                cu_limit: 0,
                scheduled: &[ScheduledIx {
                    program_id: ID.to_bytes(),
                    metas: &tick_metas(&a.probe),
                    data: instruction::Tick::DISCRIMINATOR,
                }],
            },
            &[&[b"probe", &seed, &[ctx.bumps.probe]]],
        )?;
        a.probe.crank = a.crank.key();
        Ok(())
    }

    pub fn tick(ctx: Context<Tick>) -> Result<()> {
        let a = ctx.accounts;
        require_hydra_crank(&a.instructions_sysvar, &a.probe.crank, 0)?;
        let clock = Clock::get()?;
        a.probe
            .observe(clock.slot, clock.unix_timestamp, &a.feed.try_borrow_data()?)
    }

    pub fn cancel_tick(ctx: Context<ManageTick>) -> Result<()> {
        let a = ctx.accounts;
        require_keys_eq!(a.probe.crank, a.crank.key());
        let sponsor = a.probe.to_account_info();
        crank::cancel(
            &sponsor,
            &a.crank,
            &sponsor,
            &a.vault,
            &a.magic_program,
            &[&[b"probe", a.probe.feed.as_ref(), &[ctx.bumps.probe]]],
        )?;
        a.probe.crank = Pubkey::default();
        Ok(())
    }

    pub fn request_random(ctx: Context<RequestRandom>) -> Result<()> {
        let a = ctx.accounts;
        let clock = Clock::get()?;
        a.request(&clock)?;
        a.probe.vrf_status = VrfStatus::Pending;
        a.probe.request_slot = clock.slot;
        a.probe.request_time = clock.unix_timestamp;
        a.probe.fulfil_slot = 0;
        a.probe.randomness = [0; 32];
        Ok(())
    }

    pub fn on_random(
        ctx: Context<OnRandom>,
        randomness: [u8; 32],
        request_slot: u64,
    ) -> Result<()> {
        let probe = &mut ctx.accounts.probe;
        require!(
            probe.vrf_status == VrfStatus::Pending && probe.request_slot == request_slot,
            ProbeError::UnexpectedCallback
        );
        probe.vrf_status = VrfStatus::Fulfilled;
        probe.fulfil_slot = Clock::get()?.slot;
        probe.randomness = randomness;
        Ok(())
    }

    pub fn poke(ctx: Context<Poke>) -> Result<()> {
        let guest = &mut ctx.accounts.guest;
        guest.counter = increment(guest.counter)?;
        Ok(())
    }

    pub fn close_guest(ctx: Context<CloseGuest>) -> Result<()> {
        let a = ctx.accounts;
        MagicIntentBundleBuilder::new(
            a.owner.to_account_info(),
            a.magic_context.to_account_info(),
            a.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[a.guest.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }
}

fn delegation(validator: Pubkey) -> DelegateConfig {
    DelegateConfig {
        validator: Some(validator),
        ..Default::default()
    }
}

fn tick_metas(probe: &Account<Probe>) -> [SchedMeta; 3] {
    [
        SchedMeta::writable(probe.key().to_bytes()),
        SchedMeta::readonly(probe.feed.to_bytes()),
        SchedMeta::readonly(Instructions::id().to_bytes()),
    ]
}
