use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::vrf;
use ephemeral_rollups_sdk::vrf::consts::DEFAULT_EPHEMERAL_QUEUE;

use super::draw::request_draw;
use crate::constants::LEDGER_SEED;
use crate::payout::Ledger;
use crate::seat::Seat;

#[vrf]
#[derive(Accounts)]
pub struct StartRound<'info> {
    #[account(mut)]
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
    #[account(seeds = [LEDGER_SEED, seat.player.as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
    /// CHECK: the delegated VRF queue, checked by address.
    #[account(mut, address = DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

impl<'info> StartRound<'info> {
    pub fn handler(&mut self, player_box: u8) -> Result<()> {
        self.seat.start(player_box, self.ledger.rounds_bought)?;
        let ix = request_draw(
            self.operator.key(),
            self.oracle_queue.key(),
            self.seat.key(),
            crate::instruction::Shuffle::DISCRIMINATOR,
            self.seat.round.to_le_bytes().to_vec(),
        )?;
        self.invoke_signed_vrf(&self.operator.to_account_info(), &ix)?;
        Ok(())
    }
}
