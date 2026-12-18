use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::vrf;
use ephemeral_rollups_sdk::vrf::{
    consts::{program_identity_pubkey, DEFAULT_EPHEMERAL_QUEUE},
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};

use crate::seat::Seat;

const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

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
        let seat_key = self.seat.key();
        let seat = &mut self.seat;
        seat.open(box_idx)?;
        let opened = seat.opened();
        let round = seat.round;

        // Unique per request so a timeout retry is a distinct request.
        let mut caller_seed = [0u8; 32];
        caller_seed[..8].copy_from_slice(&Clock::get()?.slot.to_le_bytes());
        caller_seed[8] = box_idx;
        caller_seed[9] = opened;
        caller_seed[10..].copy_from_slice(&seat_key.as_ref()[..22]);

        let mut callback_args = vec![box_idx, opened];
        callback_args.extend_from_slice(&round.to_le_bytes());

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: self.operator.key(),
                oracle_queue: self.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: crate::instruction::Reveal::DISCRIMINATOR.to_vec(),
                caller_seed,
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: seat_key,
                    is_signer: false,
                    is_writable: true,
                }]),
                callback_args: Some(callback_args),
            },
            PROGRAM_IDENTITY,
        );
        self.invoke_signed_vrf(&self.operator.to_account_info(), &ix)?;
        Ok(())
    }
}
