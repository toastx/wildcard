use anchor_lang::prelude::*;

use crate::seat::Seat;

#[derive(Accounts)]
pub struct Answer<'info> {
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
}
