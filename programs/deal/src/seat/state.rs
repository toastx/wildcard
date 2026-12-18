use anchor_lang::prelude::*;

use crate::constants::HIDDEN;
use crate::payout::Payout;

/// One per player, reused for every round and delegated while they play.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Seat {
    pub player: Pubkey,
    /// Signs the player's ER transactions, so play needs no wallet popups.
    pub operator: Pubkey,
    /// Rounds started. The current or last round's number.
    pub round: u32,
    pub player_box: u8,
    /// Prize slot revealed for box i, or `HIDDEN`.
    pub boxes: [u8; 8],
    /// Asset carried by prize slot i this round, or `HIDDEN` until it is drawn.
    pub board: [u8; 8],
    pub phase: Phase,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// No round played yet.
    Idle,
    /// Waiting for the draw that puts an asset on each prize slot.
    Shuffling,
    Choose,
    Revealing {
        box_idx: u8,
    },
    Offer,
    /// Round over, not yet committed.
    Won(Payout),
    /// Round over and its commit scheduled; payable once it lands on base.
    Settled(Payout),
}

impl Seat {
    pub fn new(player: Pubkey, operator: Pubkey, bump: u8) -> Seat {
        Seat {
            player,
            operator,
            round: 0,
            player_box: 0,
            boxes: [HIDDEN; 8],
            board: [HIDDEN; 8],
            phase: Phase::Idle,
            bump,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::*;
    use crate::payout::Ledger;
    use crate::round::tests::game;

    #[test]
    fn accounts_fit_their_space() {
        let mut s = game(0);
        s.phase = Phase::Settled(Payout::Usdc(u64::MAX));
        let mut bytes = Vec::new();
        AnchorSerialize::serialize(&s, &mut bytes).unwrap();
        assert_eq!(bytes.len(), Seat::INIT_SPACE);
        assert_eq!(8 + Seat::INIT_SPACE, 104);
        assert_eq!(8 + Ledger::INIT_SPACE, 25);
        assert_eq!((ACTION_FEE_LAMPORTS, SEAT_FEE_LAMPORTS), (10_000, 250_000));
    }
}
