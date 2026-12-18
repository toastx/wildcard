use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use super::{pay, Ledger};
use crate::constants::*;
use crate::vault::Vault;

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    /// CHECK: the player's seat, delegated or not. `pay` checks owner and contents.
    #[account(seeds = [SEAT_SEED, player.key().as_ref()], bump)]
    pub seat: UncheckedAccount<'info>,
    #[account(mut, seeds = [LEDGER_SEED, player.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    pub mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = player,
        associated_token::mint = mint,
        associated_token::authority = player
    )]
    pub player_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

impl<'info> Claim<'info> {
    pub fn handler(&mut self) -> Result<()> {
        pay(
            &self.seat,
            &mut self.ledger,
            &self.vault,
            &self.vault_token,
            &self.player_token,
        )
    }
}
