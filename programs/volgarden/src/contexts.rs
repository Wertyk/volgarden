use crate::state::*;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::SysvarId;
use ephemeral_rollups_sdk::anchor::{commit, delegate, vrf, vrf_callback};
use ephemeral_rollups_sdk::vrf::consts::DEFAULT_EPHEMERAL_QUEUE;
use hydra_api::instruction::ephemeral as hydra;

pub const ORACLE: Pubkey = pubkey!("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");

#[derive(Accounts)]
#[instruction(feed: Pubkey)]
pub struct InitializeProbe<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Probe::INIT_SPACE, seeds = [b"probe", feed.as_ref()], bump)]
    pub probe: Account<'info, Probe>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(feed: Pubkey)]
pub struct DelegateProbe<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    /// CHECK: The handler checks the discriminator, admin and feed before the ownership change.
    #[account(mut, del, seeds = [b"probe", feed.as_ref()], bump, owner = crate::ID)]
    pub probe: UncheckedAccount<'info>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(owner: Pubkey)]
pub struct OpenGuest<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: Serialized before delegation to avoid writing after the owner changes.
    #[account(init, del, payer = payer, space = 8 + Guest::INIT_SPACE, seeds = [b"guest", owner.as_ref()], bump)]
    pub guest: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ManageTick<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin, seeds = [b"probe", probe.feed.as_ref()], bump)]
    pub probe: Account<'info, Probe>,
    /// CHECK: Sponsor-bound Hydra PDA, verified on creation and matched on cancellation.
    #[account(mut)]
    pub crank: UncheckedAccount<'info>,
    /// CHECK: Hydra 0.2.2 fixes both accounts in its native CPI builder.
    #[account(mut, address = hydra::EPHEMERAL_VAULT_ID)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: Hydra internally invokes Magic, even with SDK 0.20.1.
    #[account(address = hydra::MAGIC_PROGRAM_ID)]
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: CPI target.
    #[account(address = hydra::PROGRAM_ID)]
    pub hydra_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Tick<'info> {
    #[account(mut, has_one = feed, seeds = [b"probe", probe.feed.as_ref()], bump)]
    pub probe: Account<'info, Probe>,
    /// CHECK: Bound by has_one and the oracle owner constraint.
    #[account(owner = ORACLE)]
    pub feed: UncheckedAccount<'info>,
    /// CHECK: Authenticates the immediately preceding Hydra trigger.
    #[account(address = Instructions::id())]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

#[vrf]
#[derive(Accounts)]
pub struct RequestRandom<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [b"probe", probe.feed.as_ref()], bump)]
    pub probe: Account<'info, Probe>,
    /// CHECK: Only the delegated VRF queue.
    #[account(mut, address = DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct OnRandom<'info> {
    #[account(mut, seeds = [b"probe", probe.feed.as_ref()], bump)]
    pub probe: Account<'info, Probe>,
}

#[derive(Accounts)]
pub struct Poke<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, seeds = [b"guest", owner.key().as_ref()], bump)]
    pub guest: Account<'info, Guest>,
}

#[commit]
#[derive(Accounts)]
pub struct CloseGuest<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, seeds = [b"guest", owner.key().as_ref()], bump)]
    pub guest: Account<'info, Guest>,
}

use ephemeral_rollups_sdk::vrf::{
    consts::program_identity_pubkey,
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};
impl RequestRandom<'_> {
    pub fn request(&self, clock: &Clock) -> Result<()> {
        const IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

        require!(
            self.probe.vrf_status == VrfStatus::Idle
                || clock.unix_timestamp.saturating_sub(self.probe.request_time) >= 15,
            ProbeError::Pending
        );
        let slot = clock.slot.to_le_bytes();
        let mut seed = self.probe.key().to_bytes();
        seed[..8].copy_from_slice(&slot);
        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: self.payer.key(),
                oracle_queue: self.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::OnRandom::DISCRIMINATOR.to_vec(),
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: self.probe.key(),
                    is_signer: false,
                    is_writable: true,
                }]),
                caller_seed: seed,
                callback_args: Some(slot.to_vec()),
            },
            IDENTITY,
        );
        self.invoke_signed_vrf(&self.payer.to_account_info(), &ix)?;
        Ok(())
    }
}
