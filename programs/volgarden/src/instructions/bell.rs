use crate::{
    errors::{checked, GardenError},
    events::{BellRequested, SeasonSettled},
    state::Market,
};
use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::{
    anchor::{vrf, vrf_callback},
    vrf::{
        consts::{program_identity_pubkey, DEFAULT_EPHEMERAL_QUEUE},
        instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
        types::SerializableAccountMeta,
    },
};
use volgarden_domain::{BellAction, MarketError, SeasonResult};

#[vrf]
#[derive(Accounts)]
pub struct RingBell<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub market: AccountLoader<'info, Market>,
    /// CHECK: The delegated VRF queue.
    #[account(mut, address = DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct OnBell<'info> {
    #[account(mut)]
    pub market: AccountLoader<'info, Market>,
}

#[derive(Accounts)]
pub struct VoidSeason<'info> {
    #[account(mut)]
    pub market: AccountLoader<'info, Market>,
}

pub fn request(ctx: Context<RingBell>) -> Result<()> {
    const IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);
    let a = ctx.accounts;
    let mut m = a.market.load_mut()?;
    let state = m.domain();
    let collateral = state.collateral;
    let season_id = state.season_id;
    if checked(state.request_bell(Clock::get()?.unix_timestamp))? == BellAction::Voided {
        let result = state
            .results
            .iter()
            .find(|r| r.season_id == season_id)
            .ok_or(GardenError::ResultMissing)?;
        let result = *result;
        return settled(a.market.key(), &m, &result, collateral, [0; 32]);
    }
    let at = state.last_at;
    let attempt = m.bell_attempt.checked_add(1).ok_or(GardenError::Overflow)?;
    m.bell_attempt = attempt;
    drop(m);
    let season = season_id.to_le_bytes();
    let seed =
        solana_sha256_hasher::hashv(&[a.market.key().as_ref(), &season, &attempt.to_le_bytes()]);
    let ix = create_request_randomness_ix_const(
        RequestRandomnessParams {
            payer: a.payer.key(),
            oracle_queue: a.oracle_queue.key(),
            callback_program_id: crate::ID,
            callback_discriminator: crate::instruction::OnBell::DISCRIMINATOR.to_vec(),
            accounts_metas: Some(vec![SerializableAccountMeta {
                pubkey: a.market.key(),
                is_signer: false,
                is_writable: true,
            }]),
            caller_seed: seed.to_bytes(),
            callback_args: Some(season.to_vec()),
        },
        IDENTITY,
    );
    a.invoke_signed_vrf(&a.payer.to_account_info(), &ix)?;
    emit!(BellRequested {
        market: a.market.key(),
        at,
        season_id,
        attempt
    });
    Ok(())
}

pub fn callback(ctx: Context<OnBell>, randomness: [u8; 32], season_id: u64) -> Result<()> {
    let mut m = ctx.accounts.market.load_mut()?;
    let collateral = m.state.collateral;
    match m
        .domain()
        .ring(season_id, randomness, Clock::get()?.unix_timestamp)
    {
        Err(MarketError::NotDrawing | MarketError::WrongSeason) => Ok(()),
        result => settled(
            ctx.accounts.market.key(),
            &m,
            &checked(result)?,
            collateral,
            randomness,
        ),
    }
}

pub fn timeout(ctx: Context<VoidSeason>) -> Result<()> {
    let mut m = ctx.accounts.market.load_mut()?;
    let collateral = m.state.collateral;
    let result = checked(m.domain().void_expired(Clock::get()?.unix_timestamp))?;
    settled(ctx.accounts.market.key(), &m, &result, collateral, [0; 32])
}

fn settled(
    market: Pubkey,
    m: &Market,
    r: &SeasonResult,
    collateral: u64,
    randomness: [u8; 32],
) -> Result<()> {
    emit!(SeasonSettled {
        market,
        at: m.state.last_at,
        season_id: r.season_id,
        randomness: if r.void != 0 { [0; 32] } else { randomness },
        covered_seconds: m.state.covered_seconds,
        samples: m.season_samples,
        void_reason: r.void_reason,
        bell: r.bell,
        v: r.v,
        k: r.k,
        storm_ppm: r.storm_ppm,
        void: checked(r.is_void())?,
        pool: collateral
            .checked_sub(r.escrow)
            .ok_or(GardenError::InvalidReserves)?,
        escrow: r.escrow,
        open_positions: r.open_positions,
    });
    Ok(())
}

// MagicSVM's VRF always supplies a writable market. Exercise the read-only
// case directly with Anchor so the callback identity can still be a signer.
#[test]
fn callback_requires_writable_market() {
    let identity = Pubkey::new_from_array(
        ephemeral_rollups_sdk::vrf::consts::scoped_vrf_identity_const(&crate::ID).0,
    );
    let key = Pubkey::new_unique();
    let (mut signer_lamports, mut market_lamports) = (1, 1);
    let mut data = [0; Market::SPACE];
    data[..8].copy_from_slice(Market::DISCRIMINATOR);
    let accounts = [
        AccountInfo::new(
            &identity,
            true,
            false,
            &mut signer_lamports,
            &mut [],
            &crate::ID,
            false,
        ),
        AccountInfo::new(
            &key,
            false,
            false,
            &mut market_lamports,
            &mut data,
            &crate::ID,
            false,
        ),
    ];
    let result = OnBell::try_accounts(
        &crate::ID,
        &mut accounts.as_slice(),
        &[],
        &mut OnBellBumps::default(),
        &mut Default::default(),
    );
    assert_eq!(
        result.err(),
        Some(anchor_lang::error::ErrorCode::ConstraintMut.into())
    );
}
