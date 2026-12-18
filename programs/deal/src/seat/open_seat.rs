use anchor_lang::prelude::*;

use super::Seat;
use crate::constants::SEAT_SEED;

#[derive(Accounts)]
pub struct OpenSeat<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        init,
        payer = player,
        space = 8 + Seat::INIT_SPACE,
        seeds = [SEAT_SEED, player.key().as_ref()],
        bump
    )]
    pub seat: Account<'info, Seat>,
    pub system_program: Program<'info, System>,
}

impl<'info> OpenSeat<'info> {
    pub fn handler(&mut self, operator: Pubkey, bump: u8) -> Result<()> {
        let player = self.player.key();
        self.seat.set_inner(Seat::new(player, operator, bump));
        Ok(())
    }
}
