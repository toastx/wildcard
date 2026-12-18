use anchor_lang::prelude::*;

use super::{Ledger, Payout};
use crate::constants::*;
use crate::error::DealError;
use crate::round::tests::finish_round;
use crate::seat::{Phase, Seat};

#[test]
fn each_round_is_bought_once_and_paid_once() {
    let mut l = Ledger {
        rounds_bought: 0,
        rounds_paid: 0,
        won_cents: 0,
        bump: 255,
    };
    let mut s = Seat::new(Pubkey::new_unique(), Pubkey::new_unique(), 255);
    assert_eq!(
        s.start(0, l.rounds_bought).unwrap_err(),
        DealError::RoundNotBought.into()
    );
    assert_eq!(l.pay(&s).unwrap_err(), DealError::NotSettled.into());

    for round in 1..=3 {
        l.buy().unwrap();
        assert_eq!(l.buy().unwrap_err(), DealError::RoundInProgress.into());
        assert_eq!(
            s.start(8, l.rounds_bought).unwrap_err(),
            DealError::InvalidBox.into()
        );
        s.start(0, l.rounds_bought).unwrap();
        assert_eq!((s.round, s.boxes), (round, [HIDDEN; 8]));
        s.shuffle([0; 32], round).unwrap();
        // A started round does not start again.
        assert_eq!(
            s.start(0, l.rounds_bought).unwrap_err(),
            DealError::RoundNotBought.into()
        );

        finish_round(&mut s);
        assert_eq!(s.phase, Phase::Won(Payout::Usdc(1_360_000)));
        // Won is not payable until settle commits it.
        assert_eq!(l.pay(&s).unwrap_err(), DealError::NotSettled.into());
        s.settle().unwrap();
        assert_eq!(s.settle().unwrap_err(), DealError::WrongPhase.into());

        assert_eq!(l.pay(&s).unwrap(), Payout::Usdc(1_360_000));
        assert_eq!(l.pay(&s).unwrap_err(), DealError::AlreadyPaid.into());
        assert_eq!(
            (l.rounds_bought, l.rounds_paid, l.won_cents),
            (round, round, 136 * round as u64)
        );
    }
}
