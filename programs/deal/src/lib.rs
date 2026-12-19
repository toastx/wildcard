//! Deal or No Deal against a banker program, played on a MagicBlock Ephemeral Rollup.
//!
//! This file is the entrypoint: it lists the instructions and hands each one on.
//! - `seat`: the player's seat account, opening it and delegating it
//! - `round`: buying and playing a round, and the game rules
//! - `payout`: settling a finished round and paying it
//! - `vault`: the house's tokens and settings

#![allow(unexpected_cfgs)]

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::ephemeral;

pub mod constants;
pub mod error;
pub mod payout;
pub mod round;
pub mod seat;
pub mod vault;

pub use constants::*;
pub use error::*;
pub use payout::*;
pub use round::*;
pub use seat::*;
pub use vault::*;

declare_id!("J8ogff1pa8pyjxLcX8fTS6ZhQWxbD8faHJkonQeLNzv8");

#[ephemeral]
#[program]
pub mod deal {
    use super::*;

    pub fn init_vault(
        ctx: Context<InitVault>,
        validator: Pubkey,
        asset_mints: [Pubkey; 8],
    ) -> Result<()> {
        ctx.accounts.handler(validator, asset_mints, &ctx.bumps)
    }

    pub fn open_seat(ctx: Context<OpenSeat>, operator: Pubkey) -> Result<()> {
        ctx.accounts.handler(operator, ctx.bumps.seat)
    }

    /// Funds the seat's action fees and delegates it to the vault's validator.
    /// Runs once at sign-up and again after every `ROUNDS_PER_DELEGATION` rounds.
    pub fn delegate_seat(ctx: Context<DelegateSeat>) -> Result<()> {
        ctx.accounts.handler()
    }

    pub fn buy_round(ctx: Context<BuyRound>) -> Result<()> {
        ctx.accounts.handler(ctx.bumps.ledger)
    }

    pub fn start_round(ctx: Context<StartRound>, player_box: u8) -> Result<()> {
        ctx.accounts.handler(player_box)
    }

    pub fn shuffle(ctx: Context<Reveal>, randomness: [u8; 32], round: u32) -> Result<()> {
        ctx.accounts.seat.shuffle(randomness, round)
    }

    pub fn open_box(ctx: Context<OpenBox>, box_idx: u8) -> Result<()> {
        ctx.accounts.handler(box_idx)
    }

    pub fn reveal(
        ctx: Context<Reveal>,
        randomness: [u8; 32],
        box_idx: u8,
        opened: u8,
        round: u32,
    ) -> Result<()> {
        ctx.accounts.seat.reveal(randomness, box_idx, opened, round)
    }

    pub fn answer(ctx: Context<Answer>, deal: bool) -> Result<()> {
        ctx.accounts.seat.answer(deal)
    }

    /// Commits the finished round and attaches `pay_out` to that commit. The
    /// seat pays the action fee and is the escrow authority, so only this
    /// program can schedule an action that spends the player's escrow.
    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        ctx.accounts.handler()
    }

    /// Runs on base in the same transaction as the commit, called by the
    /// Delegation Program. The player's escrow pays for a new token account.
    pub fn pay_out(ctx: Context<PayOut>) -> Result<()> {
        ctx.accounts.handler()
    }

    /// The same payment, signed by the player. Needed only when MagicBlock
    /// dropped a failed `pay_out` and landed the commit without it.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        ctx.accounts.handler()
    }
}
