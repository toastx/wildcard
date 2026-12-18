use anchor_lang::prelude::*;

use crate::constants::LEDGER_SEED;
use crate::payout::Ledger;
use crate::seat::Seat;

#[derive(Accounts)]
pub struct StartRound<'info> {
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
    #[account(seeds = [LEDGER_SEED, seat.player.as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
}
