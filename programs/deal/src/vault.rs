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
    /// Slot i pays `prize_amounts[i]` of `prize_mints[i]`.
    pub prize_mints: [Pubkey; 8],
    pub prize_amounts: [u64; 8],
    pub bump: u8,
}

impl Vault {
    /// Mint and amount, in base units, that `payout` pays.
    pub fn payout_asset(&self, payout: Payout) -> (Pubkey, u64) {
        match payout {
            Payout::Usdc(amount) => (self.usdc_mint, amount),
            Payout::Prize(slot) => (
                self.prize_mints[slot as usize],
                self.prize_amounts[slot as usize],
            ),
        }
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
        prize_mints: [Pubkey; 8],
        prize_amounts: [u64; 8],
        bumps: &InitVaultBumps,
    ) -> Result<()> {
        self.vault.set_inner(Vault {
            admin: self.admin.key(),
            validator,
            usdc_mint: self.usdc_mint.key(),
            prize_mints,
            prize_amounts,
            bump: bumps.vault,
        });
        Ok(())
    }
}
