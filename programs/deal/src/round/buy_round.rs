use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::payout::Ledger;
use crate::vault::Vault;

#[derive(Accounts)]
pub struct BuyRound<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        init_if_needed,
        payer = player,
        space = 8 + Ledger::INIT_SPACE,
        seeds = [LEDGER_SEED, player.key().as_ref()],
        bump
    )]
    pub ledger: Account<'info, Ledger>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = player)]
    pub player_usdc: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = vault.usdc_mint, associated_token::authority = vault)]
    pub vault_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

impl<'info> BuyRound<'info> {
    pub fn handler(&mut self, bump: u8) -> Result<()> {
        let ledger = &mut self.ledger;
        ledger.bump = bump;
        ledger.buy()?;
        token::transfer(
            CpiContext::new(
                self.token_program.key(),
                Transfer {
                    from: self.player_usdc.to_account_info(),
                    to: self.vault_usdc.to_account_info(),
                    authority: self.player.to_account_info(),
                },
            ),
            ENTRY_CENTS * UNITS_PER_CENT,
        )
    }
}
