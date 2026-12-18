use anchor_lang::prelude::*;

use crate::constants::*;
use crate::error::DealError;
use crate::payout::Payout;
use crate::seat::{Phase, Seat};

/// Banker's offer as a percentage of the remaining average, keyed by boxes opened.
pub fn offer_pct(opened: u8) -> Option<u64> {
    match opened {
        3 => Some(80),
        5 => Some(90),
        6 => Some(95),
        _ => None,
    }
}

/// Pure transitions. Instruction handlers only load accounts and call these.
impl Seat {
    /// Starts the round just bought. `buy` refuses a new round until the last
    /// one is paid, so a matching count also means the last round is settled.
    /// Starting again before the board is drawn retries the draw.
    pub fn start(&mut self, player_box: u8, rounds_bought: u32) -> Result<()> {
        require!(player_box < BOXES, DealError::InvalidBox);
        let retry = self.phase == Phase::Shuffling && rounds_bought == self.round;
        require!(
            retry || rounds_bought == self.round + 1,
            DealError::RoundNotBought
        );
        self.round = rounds_bought;
        self.player_box = player_box;
        self.boxes = [HIDDEN; 8];
        self.board = [HIDDEN; 8];
        self.phase = Phase::Shuffling;
        Ok(())
    }

    /// VRF callback. Puts a random asset on each prize slot (Fisher-Yates, four
    /// bytes a swap). Prize values stay put, so offers and odds do not change.
    pub fn shuffle(&mut self, randomness: [u8; 32], round: u32) -> Result<()> {
        require!(
            self.phase == Phase::Shuffling && self.round == round,
            DealError::StaleCallback
        );
        self.board = [0, 1, 2, 3, 4, 5, 6, 7];
        for (i, bytes) in (1..8).rev().zip(randomness.chunks_exact(4)) {
            let rnd = u32::from_le_bytes(bytes.try_into().unwrap());
            self.board.swap(i, rnd as usize % (i + 1));
        }
        self.phase = Phase::Choose;
        Ok(())
    }

    /// Revealed boxes other than the player's.
    pub fn opened(&self) -> u8 {
        (0..BOXES)
            .filter(|&i| i != self.player_box && self.boxes[i as usize] != HIDDEN)
            .count() as u8
    }

    /// Prize slots not yet revealed in any box.
    pub fn remaining(&self) -> Vec<u8> {
        (0..BOXES).filter(|s| !self.boxes.contains(s)).collect()
    }

    /// Current offer in cents, when the opened count earns one.
    pub fn offer_cents(&self) -> Option<u64> {
        let pct = offer_pct(self.opened())?;
        let remaining = self.remaining();
        let sum: u64 = remaining.iter().map(|&s| PRIZE_CENTS[s as usize]).sum();
        Some(pct * sum / (100 * remaining.len() as u64))
    }

    /// Requests a box. With two boxes left, opening the one that is not the
    /// player's swaps it for theirs.
    pub fn open(&mut self, box_idx: u8) -> Result<()> {
        match self.phase {
            Phase::Choose | Phase::Revealing { .. } => {}
            _ => return err!(DealError::WrongPhase),
        }
        require!(box_idx < BOXES, DealError::InvalidBox);
        require!(
            self.boxes[box_idx as usize] == HIDDEN,
            DealError::BoxAlreadyOpen
        );
        if self.opened() < FINAL_OPENED {
            require!(box_idx != self.player_box, DealError::PlayerBoxLocked);
        } else if box_idx != self.player_box {
            // Only before the draw is requested: switching boxes afterwards
            // would void the pending prize and draw another.
            require!(self.phase == Phase::Choose, DealError::FinalBoxChosen);
            self.player_box = box_idx;
        }
        self.phase = Phase::Revealing { box_idx };
        Ok(())
    }

    /// VRF callback. `box_idx`, `opened` and `round` are the request's
    /// `callback_args`; a callback that does not match the live request is stale.
    pub fn reveal(
        &mut self,
        randomness: [u8; 32],
        box_idx: u8,
        opened: u8,
        round: u32,
    ) -> Result<()> {
        require!(
            self.phase == Phase::Revealing { box_idx }
                && self.opened() == opened
                && self.round == round,
            DealError::StaleCallback
        );
        let remaining = self.remaining();
        let rnd = u64::from_le_bytes(randomness[..8].try_into().unwrap());
        let slot = remaining[(rnd % remaining.len() as u64) as usize];
        self.boxes[box_idx as usize] = slot;
        self.phase = if box_idx == self.player_box {
            Phase::Won(Payout::Prize(slot))
        } else if offer_pct(self.opened()).is_some() {
            Phase::Offer
        } else {
            Phase::Choose
        };
        Ok(())
    }

    pub fn answer(&mut self, deal: bool) -> Result<()> {
        require!(self.phase == Phase::Offer, DealError::WrongPhase);
        self.phase = if deal {
            let cents = self.offer_cents().ok_or(DealError::WrongPhase)?;
            Phase::Won(Payout::Usdc(cents * UNITS_PER_CENT))
        } else {
            Phase::Choose
        };
        Ok(())
    }

    /// Closes the round. Only a `Won` round settles, so it commits once.
    pub fn settle(&mut self) -> Result<Payout> {
        let Phase::Won(payout) = self.phase else {
            return err!(DealError::WrongPhase);
        };
        self.phase = Phase::Settled(payout);
        Ok(payout)
    }
}
