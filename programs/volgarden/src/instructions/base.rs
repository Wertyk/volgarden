use crate::{
    errors::{checked, GardenError},
    instructions::ticks::crank_funding,
    state::{Market, Player},
};
use anchor_lang::{
    prelude::*,
    system_program::{transfer, Transfer},
};
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{self, Mint, MintTo, Token, TokenAccount, TransferChecked},
};
use ephemeral_rollups_sdk::{anchor::delegate, cpi::DelegateConfig};
use volgarden_domain::{Config, PlayerState, DEW_DECIMALS, GRANT};

const VALIDATOR: Pubkey = pubkey!("MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e");

fn delegation() -> DelegateConfig {
    DelegateConfig {
        validator: Some(VALIDATOR),
        ..Default::default()
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    /// CHECK: Only the address is pinned here. The rollup checks oracle ownership on every tick.
    pub feed: UncheckedAccount<'info>,
    #[account(
        init,
        payer = admin,
        space = Market::SPACE,
        seeds = [b"market", admin.key().as_ref(), feed.key().as_ref()],
        bump
    )]
    pub market: AccountLoader<'info, Market>,
    /// CHECK: PDA signs only for the mint and its vault.
    #[account(seeds = [b"authority", market.key().as_ref()], bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(
        init,
        payer = admin,
        seeds = [b"mint", market.key().as_ref()],
        bump,
        mint::decimals = DEW_DECIMALS,
        mint::authority = authority
    )]
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = admin,
        associated_token::mint = mint,
        associated_token::authority = authority
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

fn mint_dew<'info>(
    market: Pubkey,
    bump: u8,
    authority: &UncheckedAccount<'info>,
    mint: &Account<'info, Mint>,
    vault: &Account<'info, TokenAccount>,
    amount: u64,
) -> Result<()> {
    token::mint_to(
        CpiContext::new_with_signer(
            token::ID,
            MintTo {
                mint: mint.to_account_info(),
                to: vault.to_account_info(),
                authority: authority.to_account_info(),
            },
            &[&[b"authority", market.as_ref(), &[bump]]],
        ),
        amount,
    )
}

pub fn initialize_market(
    ctx: Context<Initialize>,
    treasury: u64,
    rate_window: u32,
    strike_mul_ppm: u64,
    fee_ppm: u32,
    seed_max: u64,
) -> Result<()> {
    let a = ctx.accounts;
    let config = checked(Config::new(rate_window, strike_mul_ppm, fee_ppm, seed_max))?;
    {
        let mut m = a.market.load_init()?;
        m.admin = a.admin.key();
        m.feed = a.feed.key();
        m.mint = a.mint.key();
        m.bump = ctx.bumps.market;
        m.authority_bump = ctx.bumps.authority;
        m.mint_bump = ctx.bumps.mint;
        checked(m.domain().init(treasury, config))?;
    }
    mint_dew(
        a.market.key(),
        ctx.bumps.authority,
        &a.authority,
        &a.mint,
        &a.vault,
        treasury,
    )?;
    transfer(
        CpiContext::new(
            a.system_program.key(),
            Transfer {
                from: a.admin.to_account_info(),
                to: a.market.to_account_info(),
            },
        ),
        crank_funding()?,
    )
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    /// CHECK: Bound by market seeds.
    pub feed: UncheckedAccount<'info>,
    #[account(
        mut,
        del,
        has_one = admin,
        has_one = feed,
        seeds = [b"market", admin.key().as_ref(), feed.key().as_ref()],
        bump
    )]
    pub market: AccountLoader<'info, Market>,
}

pub fn delegate(ctx: Context<DelegateMarket>) -> Result<()> {
    let a = ctx.accounts;
    // Before the CPI this account is still current. Once it succeeds the
    // base copy is DLP-owned and only the rollup can load the activated state.
    a.market.load_mut()?.delegated = 1;
    a.delegate_market(
        &a.admin,
        &[b"market", a.admin.key.as_ref(), a.feed.key.as_ref()],
        delegation(),
    )?;
    Ok(())
}

#[delegate]
#[derive(Accounts)]
#[instruction(owner: Pubkey)]
pub struct Join<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: Address only. The derived program mint authenticates this market.
    pub market: UncheckedAccount<'info>,
    /// CHECK: PDA signing for mint_to.
    #[account(seeds = [b"authority", market.key().as_ref()], bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"mint", market.key().as_ref()], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = authority)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: Initialize bytes before delegation changes the account owner.
    #[account(
        init,
        del,
        payer = payer,
        space = Player::SPACE,
        seeds = [b"player", market.key().as_ref(), owner.as_ref()],
        bump
    )]
    pub player: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

pub fn create_player(ctx: Context<Join>, owner: Pubkey) -> Result<()> {
    let a = ctx.accounts;
    {
        let mut data = a.player.try_borrow_mut_data()?;
        let (disc, body) = data.split_at_mut(Player::DISCRIMINATOR.len());
        disc.copy_from_slice(Player::DISCRIMINATOR);
        let player = bytemuck::from_bytes_mut::<Player>(body);
        player.market = a.market.key();
        player.owner = owner;
        player.bump = ctx.bumps.player;
        *player.domain() = PlayerState::new(GRANT);
    }
    mint_dew(
        a.market.key(),
        ctx.bumps.authority,
        &a.authority,
        &a.mint,
        &a.vault,
        GRANT,
    )?;
    a.delegate_player(
        &a.payer,
        &[b"player", a.market.key.as_ref(), owner.as_ref()],
        delegation(),
    )?;
    Ok(())
}

#[delegate]
#[derive(Accounts)]
pub struct Rejoin<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    /// CHECK: Used only in the player address.
    pub market: UncheckedAccount<'info>,
    /// CHECK: Program ownership and both seeds bind the original player before redelegation.
    #[account(
        mut,
        del,
        seeds = [b"player", market.key().as_ref(), owner.key().as_ref()],
        bump,
        owner = crate::ID
    )]
    pub player: UncheckedAccount<'info>,
}

pub fn redelegate(ctx: Context<Rejoin>) -> Result<()> {
    let a = ctx.accounts;
    a.delegate_player(
        &a.payer,
        &[b"player", a.market.key.as_ref(), a.owner.key.as_ref()],
        delegation(),
    )?;
    Ok(())
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    /// CHECK: Address only, bound by the player and mint PDAs.
    pub market: UncheckedAccount<'info>,
    #[account(
        mut,
        has_one = owner,
        has_one = market,
        seeds = [b"player", market.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub player: AccountLoader<'info, Player>,
    /// CHECK: PDA signing for transfer_checked.
    #[account(seeds = [b"authority", market.key().as_ref()], bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(seeds = [b"mint", market.key().as_ref()], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = authority)]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = mint,
        constraint = destination.key() != vault.key() @ GardenError::VaultDestination
    )]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn transfer_dew(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
    let a = ctx.accounts;
    require!(amount != 0, GardenError::ZeroAmount);
    let mut player = a.player.load_mut()?;
    player.state.balance = player
        .state
        .balance
        .checked_sub(amount)
        .ok_or(GardenError::InsufficientBalance)?;
    drop(player);
    token::transfer_checked(
        CpiContext::new_with_signer(
            token::ID,
            TransferChecked {
                from: a.vault.to_account_info(),
                to: a.destination.to_account_info(),
                authority: a.authority.to_account_info(),
                mint: a.mint.to_account_info(),
            },
            &[&[b"authority", a.market.key.as_ref(), &[ctx.bumps.authority]]],
        ),
        amount,
        DEW_DECIMALS,
    )
}
