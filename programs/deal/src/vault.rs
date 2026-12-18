use anchor_lang::prelude::*;
use anchor_spl::token::Mint;

use crate::constants::*;
use crate::payout::Payout;

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub admin: Pubkey,
    /// The only validator seats are delegated to: its commits decide payouts.
    pub validator: Pubkey,
    pub usdc_mint: Pubkey,
    /// The eight prize assets. Each round's board decides which value each carries.
    pub asset_mints: [Pubkey; 8],
    pub bump: u8,
}

impl Vault {
    /// Mint and amount, in base units, that `payout` pays on `board`.
    pub fn payout_asset(&self, payout: Payout, board: &[u8; 8]) -> (Pubkey, u64) {
        let mint = match payout {
            Payout::Usdc(_) => self.usdc_mint,
            Payout::Prize(slot) => self.asset_mints[board[slot as usize] as usize],
        };
        (mint, payout.cents() * UNITS_PER_CENT)
    }
}

#[derive(Accounts)]
pub struct InitVault<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Vault::INIT_SPACE, seeds = [VAULT_SEED], bump)]
    pub vault: Account<'info, Vault>,
    pub usdc_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
}

impl<'info> InitVault<'info> {
    pub fn handler(
        &mut self,
        validator: Pubkey,
        asset_mints: [Pubkey; 8],
        bumps: &InitVaultBumps,
    ) -> Result<()> {
        self.vault.set_inner(Vault {
            admin: self.admin.key(),
            validator,
            usdc_mint: self.usdc_mint.key(),
            asset_mints,
            bump: bumps.vault,
        });
        Ok(())
    }
}
