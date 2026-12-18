use anchor_lang::prelude::*;

use crate::constants::*;
use crate::error::DealError;
use crate::seat::{Phase, Seat};

/// What a player has bought and been paid. Lives on base and is never
/// delegated; the ER reads it to check that a round was bought.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Ledger {
    pub rounds_bought: u32,
    pub rounds_paid: u32,
    /// Lifetime winnings. Profit is `won_cents - ENTRY_CENTS * rounds_bought`.
    pub won_cents: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Payout {
    /// USDC base units.
    Usdc(u64),
    /// Prize slot: worth `PRIZE_CENTS[slot]`, paid in the asset the board put there.
    Prize(u8),
}

impl Payout {
    pub fn cents(&self) -> u64 {
        match self {
            Payout::Usdc(units) => units / UNITS_PER_CENT,
            Payout::Prize(slot) => PRIZE_CENTS[*slot as usize],
        }
    }
}

impl Ledger {
    /// One open round at a time: the last one must be paid before the next.
    pub fn buy(&mut self) -> Result<()> {
        require!(
            self.rounds_bought == self.rounds_paid,
            DealError::RoundInProgress
        );
        self.rounds_bought += 1;
        Ok(())
    }

    /// Marks the seat's settled round paid and returns what it pays. A round
    /// pays once: a repeat finds `rounds_paid` already at `seat.round`.
    pub fn pay(&mut self, seat: &Seat) -> Result<Payout> {
        let Phase::Settled(payout) = seat.phase else {
            return err!(DealError::NotSettled);
        };
        require!(seat.round == self.rounds_paid + 1, DealError::AlreadyPaid);
        self.rounds_paid = seat.round;
        self.won_cents += payout.cents();
        Ok(payout)
    }
}
