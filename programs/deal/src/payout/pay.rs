use anchor_lang::prelude::*;
use anchor_spl::token::{self, TokenAccount, Transfer};

use super::{Ledger, Payout};
use crate::constants::VAULT_SEED;
use crate::error::DealError;
use crate::seat::Seat;
use crate::vault::Vault;

/// Emitted on base for every paid round: the player's game history.
#[event]
pub struct RoundPaid {
    pub player: Pubkey,
    pub round: u32,
    pub player_box: u8,
    pub boxes: [u8; 8],
    pub board: [u8; 8],
    pub payout: Payout,
}

/// Pays the round committed in `seat` once. Callers check the seat and ledger
/// PDAs against the player; this checks the round and the asset.
pub(super) fn pay<'info>(
    seat: &AccountInfo<'info>,
    ledger: &mut Ledger,
    vault: &Account<'info, Vault>,
    vault_token: &Account<'info, TokenAccount>,
    player_token: &Account<'info, TokenAccount>,
) -> Result<()> {
    // On base the Delegation Program owns a delegated seat and writes only
    // validator commits to it. An undelegated seat is ours.
    require!(
        *seat.owner == ephemeral_rollups_sdk::id() || *seat.owner == crate::ID,
        DealError::InvalidSeat
    );
    let seat = Seat::try_deserialize(&mut &seat.try_borrow_data()?[..])?;
    let payout = ledger.pay(&seat)?;
    let (mint, amount) = vault.payout_asset(payout, &seat.board);
    require_keys_eq!(player_token.mint, mint, DealError::WrongMint);
    emit!(RoundPaid {
        player: seat.player,
        round: seat.round,
        player_box: seat.player_box,
        boxes: seat.boxes,
        board: seat.board,
        payout,
    });
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            Transfer {
                from: vault_token.to_account_info(),
                to: player_token.to_account_info(),
                authority: vault.to_account_info(),
            },
            &[&[VAULT_SEED, &[vault.bump]]],
        ),
        amount,
    )
}
