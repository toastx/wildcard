use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;
use ephemeral_rollups_sdk::vrf::{
    consts::program_identity_pubkey,
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};

const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

/// Asks the VRF oracle for one draw. It answers by calling the `callback`
/// instruction on `seat` with 32 random bytes followed by `args`.
pub(super) fn request_draw(
    operator: Pubkey,
    oracle_queue: Pubkey,
    seat: Pubkey,
    callback: &[u8],
    args: Vec<u8>,
) -> Result<Instruction> {
    // The slot makes a timeout retry a distinct request.
    let seed = [&Clock::get()?.slot.to_le_bytes(), &args[..], seat.as_ref()].concat();
    Ok(create_request_randomness_ix_const(
        RequestRandomnessParams {
            payer: operator,
            oracle_queue,
            callback_program_id: crate::ID,
            callback_discriminator: callback.to_vec(),
            caller_seed: seed[..32].try_into().unwrap(),
            accounts_metas: Some(vec![SerializableAccountMeta {
                pubkey: seat,
                is_signer: false,
                is_writable: true,
            }]),
            callback_args: Some(args),
        },
        PROGRAM_IDENTITY,
    ))
}
