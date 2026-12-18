use anchor_lang::prelude::*;
use anchor_lang::system_program;
use ephemeral_rollups_sdk::anchor::delegate;
use ephemeral_rollups_sdk::cpi::DelegateConfig;

use crate::constants::*;
use crate::vault::Vault;

#[delegate]
#[derive(Accounts)]
pub struct DelegateSeat<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the player's seat PDA, handed to the delegation program.
    #[account(mut, del, seeds = [SEAT_SEED, player.key().as_ref()], bump)]
    pub seat: UncheckedAccount<'info>,
}

impl<'info> DelegateSeat<'info> {
    pub fn handler(&self) -> Result<()> {
        let seat = &self.seat;
        let target = Rent::get()?.minimum_balance(seat.data_len()) + SEAT_FEE_LAMPORTS;
        let shortfall = target.saturating_sub(seat.lamports());
        if shortfall > 0 {
            system_program::transfer(
                CpiContext::new(
                    system_program::ID,
                    system_program::Transfer {
                        from: self.player.to_account_info(),
                        to: seat.to_account_info(),
                    },
                ),
                shortfall,
            )?;
        }
        let player = self.player.key();
        self.delegate_seat(
            &self.player,
            &[SEAT_SEED, player.as_ref()],
            DelegateConfig {
                validator: Some(self.vault.validator),
                ..Default::default()
            },
        )?;
        Ok(())
    }
}
