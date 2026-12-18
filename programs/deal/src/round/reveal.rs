use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::vrf_callback;

use crate::seat::Seat;

#[vrf_callback]
#[derive(Accounts)]
pub struct Reveal<'info> {
    #[account(mut)]
    pub seat: Account<'info, Seat>,
}
