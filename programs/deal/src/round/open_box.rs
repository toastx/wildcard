use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::vrf;
use ephemeral_rollups_sdk::vrf::consts::DEFAULT_EPHEMERAL_QUEUE;

use super::draw::request_draw;
use crate::seat::Seat;

#[vrf]
#[derive(Accounts)]
pub struct OpenBox<'info> {
    #[account(mut)]
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
    /// CHECK: the delegated VRF queue, checked by address.
    #[account(mut, address = DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

impl<'info> OpenBox<'info> {
    pub fn handler(&mut self, box_idx: u8) -> Result<()> {
        self.seat.open(box_idx)?;
        let mut args = vec![box_idx, self.seat.opened()];
        args.extend_from_slice(&self.seat.round.to_le_bytes());
        let ix = request_draw(
            self.operator.key(),
            self.oracle_queue.key(),
            self.seat.key(),
            crate::instruction::Reveal::DISCRIMINATOR,
            args,
        )?;
        self.invoke_signed_vrf(&self.operator.to_account_info(), &ix)?;
        Ok(())
    }
}
