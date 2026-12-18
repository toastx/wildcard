use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};
use ephemeral_rollups_sdk::anchor::action;
use ephemeral_rollups_sdk::pda::ephemeral_balance_pda_from_payer;

use super::{pay, Ledger};
use crate::constants::*;
use crate::error::DealError;
use crate::vault::Vault;

/// `settle` lists these accounts in this order up to `system_program`; the
/// Delegation Program appends the last three.
#[action]
#[derive(Accounts)]
pub struct PayOut<'info> {
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [LEDGER_SEED, player.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
    /// CHECK: bound to the seat by the `escrow_auth` seeds.
    pub player: UncheckedAccount<'info>,
    pub mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = escrow,
        associated_token::mint = mint,
        associated_token::authority = player
    )]
    pub player_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    /// CHECK: the program that scheduled the action.
    #[account(address = crate::ID @ DealError::Unauthorized)]
    pub source_program: UncheckedAccount<'info>,
    /// CHECK: the player's seat. Only this program signs for it, so no other
    /// program can schedule this action. `pay` checks its owner and contents.
    #[account(seeds = [SEAT_SEED, player.key().as_ref()], bump)]
    pub escrow_auth: UncheckedAccount<'info>,
    /// CHECK: only the Delegation Program signs for this PDA, so its signature
    /// proves the call came from a post-commit action.
    #[account(
        mut,
        signer @ DealError::Unauthorized,
        address = ephemeral_balance_pda_from_payer(&escrow_auth.key(), ESCROW_INDEX)
            @ DealError::Unauthorized
    )]
    pub escrow: UncheckedAccount<'info>,
}

impl<'info> PayOut<'info> {
    pub fn handler(&mut self) -> Result<()> {
        pay(
            &self.escrow_auth,
            &mut self.ledger,
            &self.vault,
            &self.vault_token,
            &self.player_token,
        )
    }
}
