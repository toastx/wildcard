#![allow(unexpected_cfgs)]

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::{get_associated_token_address, AssociatedToken};
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use ephemeral_rollups_sdk::anchor::{action, commit, delegate, ephemeral, vrf, vrf_callback};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::{CallHandler, MagicIntentBundleBuilder};
use ephemeral_rollups_sdk::pda::{
    ephemeral_balance_pda_from_payer, magic_fee_vault_pda_from_validator,
};
use ephemeral_rollups_sdk::vrf::{
    consts::{program_identity_pubkey, DEFAULT_EPHEMERAL_QUEUE},
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};
use ephemeral_rollups_sdk::{ActionArgs, ShortAccountMeta};

declare_id!("4Heg3s7AmUKonSac1pSm9KTWxZeJcWWZFRcxznYp9f6s");

pub const PRIZE_CENTS: [u64; 8] = [1500, 900, 550, 400, 250, 100, 75, 25];
pub const ENTRY_CENTS: u64 = 500;
/// USDC has 6 decimals, so one cent is 10^4 base units.
pub const USDC_PER_CENT: u64 = 10_000;
pub const HIDDEN: u8 = u8::MAX;
pub const BOXES: u8 = 8;
/// Opens after which the player sees the last offer and may then open their own box.
pub const FINAL_OPENED: u8 = 6;

/// The seat commits once per round. Commits 1 to 25 of a delegation carry no
/// commit fee, so round 25, 50, ... also undelegates and the next buy delegates again.
pub const ROUNDS_PER_DELEGATION: u32 = 25;
pub const PAY_OUT_COMPUTE_UNITS: u32 = 200_000;
/// MagicBlock's action fee per settle: 50,000 micro-lamports per requested CU.
pub const ACTION_FEE_LAMPORTS: u64 = PAY_OUT_COMPUTE_UNITS as u64 * 50_000 / 1_000_000;
/// Lamports the seat holds above rent to pay its own action fees for one delegation.
pub const SEAT_FEE_LAMPORTS: u64 = ROUNDS_PER_DELEGATION as u64 * ACTION_FEE_LAMPORTS;
/// `ActionArgs::new` schedules with this escrow index.
pub const ESCROW_INDEX: u8 = 255;

pub const VAULT_SEED: &[u8] = b"vault";
pub const SEAT_SEED: &[u8] = b"seat";
pub const LEDGER_SEED: &[u8] = b"ledger";

const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

#[ephemeral]
#[program]
pub mod deal {
    use super::*;

    pub fn init_vault(
        ctx: Context<InitVault>,
        validator: Pubkey,
        prize_mints: [Pubkey; 8],
        prize_amounts: [u64; 8],
    ) -> Result<()> {
        ctx.accounts.vault.set_inner(Vault {
            admin: ctx.accounts.admin.key(),
            validator,
            usdc_mint: ctx.accounts.usdc_mint.key(),
            prize_mints,
            prize_amounts,
            bump: ctx.bumps.vault,
        });
        Ok(())
    }

    pub fn open_seat(ctx: Context<OpenSeat>, operator: Pubkey) -> Result<()> {
        let player = ctx.accounts.player.key();
        ctx.accounts
            .seat
            .set_inner(Seat::new(player, operator, ctx.bumps.seat));
        Ok(())
    }

    /// Funds the seat's action fees and delegates it to the vault's validator.
    /// Runs once at sign-up and again after every `ROUNDS_PER_DELEGATION` rounds.
    pub fn delegate_seat(ctx: Context<DelegateSeat>) -> Result<()> {
        let seat = &ctx.accounts.seat;
        let target = Rent::get()?.minimum_balance(seat.data_len()) + SEAT_FEE_LAMPORTS;
        let shortfall = target.saturating_sub(seat.lamports());
        if shortfall > 0 {
            system_program::transfer(
                CpiContext::new(
                    system_program::ID,
                    system_program::Transfer {
                        from: ctx.accounts.player.to_account_info(),
                        to: seat.to_account_info(),
                    },
                ),
                shortfall,
            )?;
        }
        let player = ctx.accounts.player.key();
        ctx.accounts.delegate_seat(
            &ctx.accounts.player,
            &[SEAT_SEED, player.as_ref()],
            DelegateConfig {
                validator: Some(ctx.accounts.vault.validator),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    pub fn buy_round(ctx: Context<BuyRound>) -> Result<()> {
        let ledger = &mut ctx.accounts.ledger;
        ledger.bump = ctx.bumps.ledger;
        ledger.buy()?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.player_usdc.to_account_info(),
                    to: ctx.accounts.vault_usdc.to_account_info(),
                    authority: ctx.accounts.player.to_account_info(),
                },
            ),
            ENTRY_CENTS * USDC_PER_CENT,
        )
    }

    pub fn start_round(ctx: Context<StartRound>, player_box: u8) -> Result<()> {
        ctx.accounts
            .seat
            .start(player_box, ctx.accounts.ledger.rounds_bought)
    }

    pub fn open_box(ctx: Context<OpenBox>, box_idx: u8) -> Result<()> {
        let seat_key = ctx.accounts.seat.key();
        let seat = &mut ctx.accounts.seat;
        seat.open(box_idx)?;
        let opened = seat.opened();
        let round = seat.round;

        // Unique per request so a timeout retry is a distinct request.
        let mut caller_seed = [0u8; 32];
        caller_seed[..8].copy_from_slice(&Clock::get()?.slot.to_le_bytes());
        caller_seed[8] = box_idx;
        caller_seed[9] = opened;
        caller_seed[10..].copy_from_slice(&seat_key.as_ref()[..22]);

        let mut callback_args = vec![box_idx, opened];
        callback_args.extend_from_slice(&round.to_le_bytes());

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.operator.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: instruction::Reveal::DISCRIMINATOR.to_vec(),
                caller_seed,
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: seat_key,
                    is_signer: false,
                    is_writable: true,
                }]),
                callback_args: Some(callback_args),
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.operator.to_account_info(), &ix)?;
        Ok(())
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
        let payout = ctx.accounts.seat.settle()?;
        // The commit reads the account's bytes, so write the new phase first.
        ctx.accounts.seat.exit(&crate::ID)?;

        let seat = &ctx.accounts.seat;
        let vault = &ctx.accounts.vault;
        let (player, round, bump) = (seat.player, seat.round, seat.bump);
        let mint = vault.payout_asset(payout).0;

        let meta = |pubkey: Pubkey, is_writable: bool| ShortAccountMeta {
            pubkey: pubkey.to_bytes().into(),
            is_writable,
        };
        let pay_out = CallHandler {
            destination_program: crate::ID,
            // The account order of `PayOut`, up to `source_program`.
            accounts: vec![
                meta(vault.key(), false),
                meta(
                    Pubkey::find_program_address(&[LEDGER_SEED, player.as_ref()], &crate::ID).0,
                    true,
                ),
                meta(player, false),
                meta(mint, false),
                meta(get_associated_token_address(&vault.key(), &mint), true),
                meta(get_associated_token_address(&player, &mint), true),
                meta(token::ID, false),
                meta(anchor_spl::associated_token::ID, false),
                meta(system_program::ID, false),
            ],
            args: ActionArgs::new(anchor_lang::InstructionData::data(&instruction::PayOut {})),
            escrow_authority: seat.to_account_info(),
            compute_units: PAY_OUT_COMPUTE_UNITS,
        };

        let builder = MagicIntentBundleBuilder::new(
            seat.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .magic_fee_vault(ctx.accounts.magic_fee_vault.to_account_info());
        let signer: &[&[u8]] = &[SEAT_SEED, player.as_ref(), &[bump]];
        if round % ROUNDS_PER_DELEGATION == 0 {
            builder
                .commit_and_undelegate(&[seat.to_account_info()])
                .add_post_commit_actions([pay_out])
                .build_and_invoke_signed(&[signer])?;
        } else {
            builder
                .commit(&[seat.to_account_info()])
                .add_post_commit_actions([pay_out])
                .build_and_invoke_signed(&[signer])?;
        }
        Ok(())
    }

    /// Runs on base in the same transaction as the commit, called by the
    /// Delegation Program. The player's escrow pays for a new token account.
    pub fn pay_out(ctx: Context<PayOut>) -> Result<()> {
        let a = ctx.accounts;
        pay(
            &a.escrow_auth,
            &mut a.ledger,
            &a.vault,
            &a.vault_token,
            &a.player_token,
        )
    }

    /// The same payment, signed by the player. Needed only when MagicBlock
    /// dropped a failed `pay_out` and landed the commit without it.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let a = ctx.accounts;
        pay(
            &a.seat,
            &mut a.ledger,
            &a.vault,
            &a.vault_token,
            &a.player_token,
        )
    }
}

/// Pays the round committed in `seat` once. Callers check the seat and ledger
/// PDAs against the player; this checks the round and the asset.
fn pay<'info>(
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
    let (mint, amount) = vault.payout_asset(payout);
    require_keys_eq!(player_token.mint, mint, DealError::WrongMint);
    emit!(RoundPaid {
        player: seat.player,
        round: seat.round,
        player_box: seat.player_box,
        boxes: seat.boxes,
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

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub admin: Pubkey,
    /// The only validator seats are delegated to: its commits decide payouts.
    pub validator: Pubkey,
    pub usdc_mint: Pubkey,
    /// Slot i pays `prize_amounts[i]` of `prize_mints[i]`.
    pub prize_mints: [Pubkey; 8],
    pub prize_amounts: [u64; 8],
    pub bump: u8,
}

impl Vault {
    /// Mint and amount, in base units, that `payout` pays.
    pub fn payout_asset(&self, payout: Payout) -> (Pubkey, u64) {
        match payout {
            Payout::Usdc(amount) => (self.usdc_mint, amount),
            Payout::Prize(slot) => (
                self.prize_mints[slot as usize],
                self.prize_amounts[slot as usize],
            ),
        }
    }
}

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
    pub phase: Phase,
    pub bump: u8,
}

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
pub enum Phase {
    /// No round played yet.
    Idle,
    Choose,
    Revealing { box_idx: u8 },
    Offer,
    /// Round over, not yet committed.
    Won(Payout),
    /// Round over and its commit scheduled; payable once it lands on base.
    Settled(Payout),
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Payout {
    /// USDC base units.
    Usdc(u64),
    /// Prize slot, paid as `prize_amounts[slot]` of `prize_mints[slot]`.
    Prize(u8),
}

impl Payout {
    pub fn cents(&self) -> u64 {
        match self {
            Payout::Usdc(units) => units / USDC_PER_CENT,
            Payout::Prize(slot) => PRIZE_CENTS[*slot as usize],
        }
    }
}

/// Emitted on base for every paid round: the player's game history.
#[event]
pub struct RoundPaid {
    pub player: Pubkey,
    pub round: u32,
    pub player_box: u8,
    pub boxes: [u8; 8],
    pub payout: Payout,
}

/// Banker's offer as a percentage of the remaining average, keyed by boxes opened.
pub fn offer_pct(opened: u8) -> Option<u64> {
    match opened {
        3 => Some(80),
        5 => Some(90),
        6 => Some(95),
        _ => None,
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

/// Pure transitions. Instruction handlers only load accounts and call these.
impl Seat {
    pub fn new(player: Pubkey, operator: Pubkey, bump: u8) -> Seat {
        Seat {
            player,
            operator,
            round: 0,
            player_box: 0,
            boxes: [HIDDEN; 8],
            phase: Phase::Idle,
            bump,
        }
    }

    /// Starts the round just bought. `buy` refuses a new round until the last
    /// one is paid, so a matching count also means the last round is settled.
    pub fn start(&mut self, player_box: u8, rounds_bought: u32) -> Result<()> {
        require!(player_box < BOXES, DealError::InvalidBox);
        require!(rounds_bought == self.round + 1, DealError::RoundNotBought);
        self.round = rounds_bought;
        self.player_box = player_box;
        self.boxes = [HIDDEN; 8];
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

    pub fn open(&mut self, box_idx: u8) -> Result<()> {
        match self.phase {
            Phase::Choose | Phase::Revealing { .. } => {}
            _ => return err!(DealError::WrongPhase),
        }
        require!(box_idx < BOXES, DealError::InvalidBox);
        require!(self.boxes[box_idx as usize] == HIDDEN, DealError::BoxAlreadyOpen);
        let final_open = self.opened() == FINAL_OPENED;
        let is_player_box = box_idx == self.player_box;
        require!(final_open || !is_player_box, DealError::PlayerBoxLocked);
        require!(!final_open || is_player_box, DealError::MustOpenPlayerBox);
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
            Phase::Won(Payout::Usdc(cents * USDC_PER_CENT))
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

#[error_code]
pub enum DealError {
    #[msg("Box index out of range")]
    InvalidBox,
    #[msg("Box already opened")]
    BoxAlreadyOpen,
    #[msg("The player's box opens only after six other boxes")]
    PlayerBoxLocked,
    #[msg("After six opens only the player's box may be opened")]
    MustOpenPlayerBox,
    #[msg("Instruction not allowed in the current phase")]
    WrongPhase,
    #[msg("Callback does not match the pending open")]
    StaleCallback,
    #[msg("Round is not settled")]
    NotSettled,
    #[msg("Mint does not match the payout")]
    WrongMint,
    #[msg("The last round bought is not finished and paid")]
    RoundInProgress,
    #[msg("Buy a round first")]
    RoundNotBought,
    #[msg("Round already paid")]
    AlreadyPaid,
    #[msg("Not a seat account")]
    InvalidSeat,
    #[msg("Only the Delegation Program may run this action")]
    Unauthorized,
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitVault<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Vault::INIT_SPACE, seeds = [VAULT_SEED], bump)]
    pub vault: Account<'info, Vault>,
    pub usdc_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenSeat<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        init,
        payer = player,
        space = 8 + Seat::INIT_SPACE,
        seeds = [SEAT_SEED, player.key().as_ref()],
        bump
    )]
    pub seat: Account<'info, Seat>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateSeat<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the player's seat PDA, handed to the delegation program.
    #[account(mut, del, seeds = [SEAT_SEED, player.key().as_ref()], bump)]
    pub seat: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct BuyRound<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        init_if_needed,
        payer = player,
        space = 8 + Ledger::INIT_SPACE,
        seeds = [LEDGER_SEED, player.key().as_ref()],
        bump
    )]
    pub ledger: Account<'info, Ledger>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = player)]
    pub player_usdc: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = vault.usdc_mint, associated_token::authority = vault)]
    pub vault_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct StartRound<'info> {
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
    #[account(seeds = [LEDGER_SEED, seat.player.as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
}

#[vrf]
#[derive(Accounts)]
pub struct OpenBox<'info> {
    #[account(mut)]
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
    /// CHECK: the delegated VRF queue, checked by address.
    #[account(mut, address = DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct Reveal<'info> {
    #[account(mut)]
    pub seat: Account<'info, Seat>,
}

#[derive(Accounts)]
pub struct Answer<'info> {
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
}

#[commit]
#[derive(Accounts)]
pub struct Settle<'info> {
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the validator's commit fee vault, checked by address.
    #[account(mut, address = magic_fee_vault_pda_from_validator(&vault.validator))]
    pub magic_fee_vault: UncheckedAccount<'info>,
    /// CHECK: destination program of the scheduled action.
    #[account(address = crate::ID)]
    pub deal_program: UncheckedAccount<'info>,
}

/// `settle` lists these accounts in this order up to `system_program`; the
/// Delegation Program appends the last three.
#[action]
#[derive(Accounts)]
pub struct PayOut<'info> {
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [LEDGER_SEED, player.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
    /// CHECK: bound to the seat by the `escrow_auth` seeds.
    pub player: UncheckedAccount<'info>,
    pub mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = escrow,
        associated_token::mint = mint,
        associated_token::authority = player
    )]
    pub player_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    /// CHECK: the program that scheduled the action.
    #[account(address = crate::ID @ DealError::Unauthorized)]
    pub source_program: UncheckedAccount<'info>,
    /// CHECK: the player's seat. Only this program signs for it, so no other
    /// program can schedule this action. `pay` checks its owner and contents.
    #[account(seeds = [SEAT_SEED, player.key().as_ref()], bump)]
    pub escrow_auth: UncheckedAccount<'info>,
    /// CHECK: only the Delegation Program signs for this PDA, so its signature
    /// proves the call came from a post-commit action.
    #[account(
        mut,
        signer @ DealError::Unauthorized,
        address = ephemeral_balance_pda_from_payer(&escrow_auth.key(), ESCROW_INDEX)
            @ DealError::Unauthorized
    )]
    pub escrow: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    /// CHECK: the player's seat, delegated or not. `pay` checks owner and contents.
    #[account(seeds = [SEAT_SEED, player.key().as_ref()], bump)]
    pub seat: UncheckedAccount<'info>,
    #[account(mut, seeds = [LEDGER_SEED, player.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    pub mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = player,
        associated_token::mint = mint,
        associated_token::authority = player
    )]
    pub player_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rnd(n: u64) -> [u8; 32] {
        let mut r = [0u8; 32];
        r[..8].copy_from_slice(&n.to_le_bytes());
        r
    }

    /// A seat in its first round.
    fn game(player_box: u8) -> Seat {
        let mut s = Seat::new(Pubkey::new_unique(), Pubkey::new_unique(), 255);
        s.start(player_box, 1).unwrap();
        s
    }

    /// Opens `box_idx` and reveals it with `r`, returning the revealed slot.
    fn open_reveal(g: &mut Seat, box_idx: u8, r: u64) -> u8 {
        g.open(box_idx).unwrap();
        let opened = g.opened();
        g.reveal(rnd(r), box_idx, opened, g.round).unwrap();
        g.boxes[box_idx as usize]
    }

    #[test]
    fn offer_pct_table() {
        let table: Vec<_> = (0..=7).map(offer_pct).collect();
        assert_eq!(
            table,
            [None, None, None, Some(80), None, Some(90), Some(95), None]
        );
    }

    #[test]
    fn offer_math() {
        let mut g = game(7);
        // Reveal the three biggest prizes: rnd 0 always picks remaining[0].
        for b in 0..3 {
            open_reveal(&mut g, b, 0);
        }
        assert_eq!(&g.boxes[..3], &[0, 1, 2]);
        assert_eq!(g.remaining(), vec![3, 4, 5, 6, 7]);
        // 80% of (400+250+100+75+25)/5 = 80% of 170 = 136.
        assert_eq!(g.offer_cents(), Some(136));
        g.answer(true).unwrap();
        assert_eq!(g.phase, Phase::Won(Payout::Usdc(136 * USDC_PER_CENT)));

        // 95% of (1500+25)/2 = 724.375, floored.
        let mut g = game(0);
        g.boxes = [HIDDEN, 1, 2, 3, 4, 5, 6, HIDDEN];
        assert_eq!(g.opened(), 6);
        assert_eq!(g.remaining(), vec![0, 7]);
        assert_eq!(g.offer_cents(), Some(724));

        // 90% at five opens: remaining 1500, 900, 25 -> 90% of 808.33 = 727.
        g.boxes = [HIDDEN, 3, 4, 5, 6, 2, HIDDEN, HIDDEN];
        assert_eq!(g.opened(), 5);
        assert_eq!(g.offer_cents(), Some(727));

        g.boxes = [HIDDEN, 3, 4, 5, 6, HIDDEN, HIDDEN, HIDDEN];
        assert_eq!(g.offer_cents(), None);
    }

    #[test]
    fn remaining_draw_takes_rnd_mod_len_of_unrevealed_slots() {
        let mut g = game(7);
        // 8 remaining: rnd 13 -> index 5 -> slot 5.
        assert_eq!(open_reveal(&mut g, 0, 13), 5);
        assert_eq!(g.remaining(), vec![0, 1, 2, 3, 4, 6, 7]);
        // 7 remaining: rnd 12 -> index 5 -> slot 6 (slot 5 is skipped).
        assert_eq!(open_reveal(&mut g, 1, 12), 6);
        // Only the low 8 bytes matter.
        let mut r = rnd(0);
        r[8..].fill(0xff);
        g.open(2).unwrap();
        g.reveal(r, 2, 2, g.round).unwrap();
        assert_eq!(g.boxes[2], 0);
        // Draws never repeat a slot.
        let mut seen = g.boxes.to_vec();
        seen.retain(|&s| s != HIDDEN);
        seen.sort();
        seen.dedup();
        assert_eq!(seen.len(), 3);
    }

    #[test]
    fn transition_table() {
        let mut g = game(4);
        assert_eq!(g.phase, Phase::Choose);
        assert_eq!(g.answer(true).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.reveal(rnd(0), 0, 0, g.round).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g.settle().unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.open(8).unwrap_err(), DealError::InvalidBox.into());

        // Choose -> Revealing; a retry may move to another box.
        g.open(0).unwrap();
        assert_eq!(g.phase, Phase::Revealing { box_idx: 0 });
        g.open(0).unwrap();
        g.open(1).unwrap();
        assert_eq!(g.phase, Phase::Revealing { box_idx: 1 });
        assert_eq!(g.answer(false).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.settle().unwrap_err(), DealError::WrongPhase.into());
        // The superseded request for box 0 is stale.
        assert_eq!(g.reveal(rnd(0), 0, 0, g.round).unwrap_err(), DealError::StaleCallback.into());

        // Revealing -> Choose below three opens.
        g.reveal(rnd(0), 1, 0, g.round).unwrap();
        assert_eq!(g.phase, Phase::Choose);
        assert_eq!(g.open(1).unwrap_err(), DealError::BoxAlreadyOpen.into());
        open_reveal(&mut g, 0, 0);
        assert_eq!(g.phase, Phase::Choose);

        // Revealing -> Offer at three opens.
        open_reveal(&mut g, 2, 0);
        assert_eq!(g.phase, Phase::Offer);
        assert_eq!(g.open(3).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.reveal(rnd(0), 2, 2, g.round).unwrap_err(), DealError::StaleCallback.into());

        // Offer -> Choose on no deal; Offer again at five and six.
        g.answer(false).unwrap();
        assert_eq!(g.phase, Phase::Choose);
        open_reveal(&mut g, 3, 0);
        assert_eq!(g.phase, Phase::Choose);
        open_reveal(&mut g, 5, 0);
        assert_eq!(g.phase, Phase::Offer);
        g.answer(false).unwrap();
        open_reveal(&mut g, 6, 0);
        assert_eq!((g.opened(), g.phase), (6, Phase::Offer));
        g.answer(false).unwrap();

        // Final open must be the player's box, and it settles to its prize.
        assert_eq!(g.open(7).unwrap_err(), DealError::MustOpenPlayerBox.into());
        let slot = open_reveal(&mut g, 4, 1);
        assert_eq!(g.phase, Phase::Won(Payout::Prize(slot)));
        assert_eq!(g.open(7).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.answer(true).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.reveal(rnd(0), 4, 6, g.round).unwrap_err(), DealError::StaleCallback.into());
    }

    #[test]
    fn player_box_is_locked_until_six_opens() {
        let mut g = game(2);
        for (b, opened) in [(0u8, 0u8), (1, 1), (3, 2), (4, 3), (5, 4), (6, 5)] {
            assert_eq!(g.opened(), opened);
            assert_eq!(g.open(2).unwrap_err(), DealError::PlayerBoxLocked.into());
            open_reveal(&mut g, b, 0);
            if g.phase == Phase::Offer {
                g.answer(false).unwrap();
            }
        }
        assert_eq!(g.opened(), 6);
        g.open(2).unwrap();
    }

    #[test]
    fn duplicate_and_stale_callbacks_are_rejected() {
        let mut g = game(7);
        g.open(0).unwrap();
        // Retried request for the same open: identical args, first one wins.
        g.reveal(rnd(3), 0, 0, g.round).unwrap();
        let after_first = g.clone();
        assert_eq!(g.reveal(rnd(4), 0, 0, g.round).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g, after_first);

        // A late callback for open N must not land on open N+1.
        g.open(1).unwrap();
        assert_eq!(g.reveal(rnd(5), 1, 0, g.round).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g.reveal(rnd(5), 0, 0, g.round).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g.phase, Phase::Revealing { box_idx: 1 });
        g.reveal(rnd(5), 1, 1, g.round).unwrap();
    }

    #[test]
    fn deal_at_offer_pays_usdc() {
        let mut g = game(0);
        for b in 1..4 {
            open_reveal(&mut g, b, 0);
        }
        let offer = g.offer_cents().unwrap();
        g.answer(true).unwrap();
        assert_eq!(g.settle().unwrap(), Payout::Usdc(offer * USDC_PER_CENT));
    }

    /// splitmix64: deterministic randomness without a dev dependency.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }
    }

    /// Plays one game, taking a deal at the offer after `deal_at` opens if given.
    /// Returns the payout in cents.
    fn play(rng: &mut Rng, deal_at: Option<u8>) -> u64 {
        let mut g = game((rng.next() % 8) as u8);
        loop {
            match g.phase {
                Phase::Choose => {
                    let b = if g.opened() == FINAL_OPENED {
                        g.player_box
                    } else {
                        (0..BOXES)
                            .find(|&b| b != g.player_box && g.boxes[b as usize] == HIDDEN)
                            .unwrap()
                    };
                    g.open(b).unwrap();
                }
                Phase::Revealing { box_idx } => {
                    let opened = g.opened();
                    g.reveal(rnd(rng.next()), box_idx, opened, g.round).unwrap();
                }
                Phase::Offer => g.answer(Some(g.opened()) == deal_at).unwrap(),
                Phase::Won(Payout::Prize(slot)) => return PRIZE_CENTS[slot as usize],
                Phase::Won(Payout::Usdc(units)) => return units / USDC_PER_CENT,
                Phase::Idle | Phase::Settled(_) => unreachable!("round is in play"),
            }
        }
    }

    #[test]
    fn always_no_deal_sim_matches_prize_average() {
        const GAMES: u64 = 100_000;
        let mut rng = Rng(42);
        let mut counts = [0u64; 8];
        let mut total = 0u64;
        for _ in 0..GAMES {
            let cents = play(&mut rng, None);
            total += cents;
            counts[PRIZE_CENTS.iter().position(|&p| p == cents).unwrap()] += 1;
        }
        let sum: u64 = PRIZE_CENTS.iter().sum();
        assert_eq!(sum, 3800);
        // Mean payout is the prize average, 3800 / 8 = 475 cents.
        let mean = total as f64 / GAMES as f64;
        let expected = sum as f64 / 8.0;
        assert!((mean - expected).abs() < expected * 0.01, "mean {mean}");
        // Each slot lands in the player's box with probability 1/8.
        for c in counts {
            let p = c as f64 / GAMES as f64;
            assert!((p - 0.125).abs() < 0.005, "slot frequency {p}");
        }
        // House edge at least 5% against the entry fee.
        assert!(mean <= ENTRY_CENTS as f64 * 0.96, "mean {mean}");
    }

    #[test]
    fn taking_any_deal_only_raises_the_edge() {
        const GAMES: u64 = 100_000;
        let no_deal = (0..GAMES).map({
            let mut rng = Rng(7);
            move |_| play(&mut rng, None)
        });
        let no_deal_mean = no_deal.sum::<u64>() as f64 / GAMES as f64;
        for deal_at in [3, 5, 6] {
            let mut rng = Rng(7);
            let mean = (0..GAMES).map(|_| play(&mut rng, Some(deal_at))).sum::<u64>() as f64
                / GAMES as f64;
            assert!(mean < no_deal_mean, "deal at {deal_at}: {mean} vs {no_deal_mean}");
            assert!(mean <= ENTRY_CENTS as f64 * 0.95, "deal at {deal_at}: {mean}");
        }
    }

    /// Deals at the first offer, so the round is over.
    fn finish_round(s: &mut Seat) {
        for b in 1..4 {
            open_reveal(s, b, 0);
        }
        s.answer(true).unwrap();
    }

    #[test]
    fn each_round_is_bought_once_and_paid_once() {
        let mut l = Ledger { rounds_bought: 0, rounds_paid: 0, won_cents: 0, bump: 255 };
        let mut s = Seat::new(Pubkey::new_unique(), Pubkey::new_unique(), 255);
        assert_eq!(s.start(0, l.rounds_bought).unwrap_err(), DealError::RoundNotBought.into());
        assert_eq!(l.pay(&s).unwrap_err(), DealError::NotSettled.into());

        for round in 1..=3 {
            l.buy().unwrap();
            assert_eq!(l.buy().unwrap_err(), DealError::RoundInProgress.into());
            assert_eq!(s.start(8, l.rounds_bought).unwrap_err(), DealError::InvalidBox.into());
            s.start(0, l.rounds_bought).unwrap();
            assert_eq!((s.round, s.boxes), (round, [HIDDEN; 8]));
            // A bought round starts once.
            assert_eq!(s.start(0, l.rounds_bought).unwrap_err(), DealError::RoundNotBought.into());

            finish_round(&mut s);
            assert_eq!(s.phase, Phase::Won(Payout::Usdc(1_360_000)));
            // Won is not payable until settle commits it.
            assert_eq!(l.pay(&s).unwrap_err(), DealError::NotSettled.into());
            s.settle().unwrap();
            assert_eq!(s.settle().unwrap_err(), DealError::WrongPhase.into());

            assert_eq!(l.pay(&s).unwrap(), Payout::Usdc(1_360_000));
            assert_eq!(l.pay(&s).unwrap_err(), DealError::AlreadyPaid.into());
            assert_eq!((l.rounds_bought, l.rounds_paid, l.won_cents), (round, round, 136 * round as u64));
        }
    }

    #[test]
    fn a_callback_from_an_earlier_round_is_stale() {
        let mut s = game(0);
        finish_round(&mut s);
        s.settle().unwrap();
        s.start(0, 2).unwrap();
        s.open(1).unwrap();
        // Same box and same opened count as round 1's first open.
        assert_eq!(s.reveal(rnd(0), 1, 0, 1).unwrap_err(), DealError::StaleCallback.into());
        s.reveal(rnd(0), 1, 0, 2).unwrap();
    }

    #[test]
    fn accounts_fit_their_space() {
        let mut s = game(0);
        s.phase = Phase::Settled(Payout::Usdc(u64::MAX));
        let mut bytes = Vec::new();
        AnchorSerialize::serialize(&s, &mut bytes).unwrap();
        assert_eq!(bytes.len(), Seat::INIT_SPACE);
        assert_eq!(8 + Seat::INIT_SPACE, 96);
        assert_eq!(8 + Ledger::INIT_SPACE, 25);
        assert_eq!((ACTION_FEE_LAMPORTS, SEAT_FEE_LAMPORTS), (10_000, 250_000));
    }
}
