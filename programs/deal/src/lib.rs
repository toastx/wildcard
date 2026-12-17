#![allow(unexpected_cfgs)]

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral, vrf, vrf_callback};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::MagicIntentBundleBuilder;
use ephemeral_rollups_sdk::vrf::{
    consts::{program_identity_pubkey, DEFAULT_EPHEMERAL_QUEUE},
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};

declare_id!("4Heg3s7AmUKonSac1pSm9KTWxZeJcWWZFRcxznYp9f6s");

pub const PRIZE_CENTS: [u64; 8] = [1500, 900, 550, 400, 250, 100, 75, 25];
pub const ENTRY_CENTS: u64 = 500;
/// USDC has 6 decimals, so one cent is 10^4 base units.
pub const USDC_PER_CENT: u64 = 10_000;
pub const HIDDEN: u8 = u8::MAX;
pub const BOXES: u8 = 8;
/// Opens after which the player sees the last offer and may then open their own box.
pub const FINAL_OPENED: u8 = 6;

pub const VAULT_SEED: &[u8] = b"vault";
pub const GAME_SEED: &[u8] = b"game";

const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

#[ephemeral]
#[program]
pub mod deal {
    use super::*;

    pub fn init_vault(
        ctx: Context<InitVault>,
        prize_mints: [Pubkey; 8],
        prize_amounts: [u64; 8],
    ) -> Result<()> {
        ctx.accounts.vault.set_inner(Vault {
            admin: ctx.accounts.admin.key(),
            usdc_mint: ctx.accounts.usdc_mint.key(),
            prize_mints,
            prize_amounts,
            bump: ctx.bumps.vault,
        });
        Ok(())
    }

    pub fn start_game(ctx: Context<StartGame>, operator: Pubkey, player_box: u8) -> Result<()> {
        let game = Game::new(ctx.accounts.player.key(), operator, player_box, ctx.bumps.game)?;
        ctx.accounts.game.set_inner(game);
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

    pub fn delegate_game(ctx: Context<DelegateGame>) -> Result<()> {
        let player = ctx.accounts.player.key();
        ctx.accounts.delegate_game(
            &ctx.accounts.player,
            &[GAME_SEED, player.as_ref()],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|v| v.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    pub fn open_box(ctx: Context<OpenBox>, box_idx: u8) -> Result<()> {
        let game_key = ctx.accounts.game.key();
        let game = &mut ctx.accounts.game;
        game.open(box_idx)?;
        let opened = game.opened();

        // Unique per request so a timeout retry is a distinct request.
        let mut caller_seed = [0u8; 32];
        caller_seed[..8].copy_from_slice(&Clock::get()?.slot.to_le_bytes());
        caller_seed[8] = box_idx;
        caller_seed[9] = opened;
        caller_seed[10..].copy_from_slice(&game_key.as_ref()[..22]);

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.operator.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: crate::ID,
                callback_discriminator: instruction::Reveal::DISCRIMINATOR.to_vec(),
                caller_seed,
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: game_key,
                    is_signer: false,
                    is_writable: true,
                }]),
                callback_args: Some(vec![box_idx, opened]),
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
    ) -> Result<()> {
        ctx.accounts.game.reveal(randomness, box_idx, opened)?;
        Ok(())
    }

    pub fn answer(ctx: Context<Answer>, deal: bool) -> Result<()> {
        ctx.accounts.game.answer(deal)?;
        Ok(())
    }

    pub fn finish(ctx: Context<Finish>) -> Result<()> {
        ctx.accounts.game.payout()?;
        MagicIntentBundleBuilder::new(
            ctx.accounts.operator.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.game.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let vault = &ctx.accounts.vault;
        let (mint, amount) = match ctx.accounts.game.payout()? {
            Payout::Usdc(amount) => (vault.usdc_mint, amount),
            Payout::Prize(slot) => (
                vault.prize_mints[slot as usize],
                vault.prize_amounts[slot as usize],
            ),
        };
        require_keys_eq!(ctx.accounts.mint.key(), mint, DealError::WrongMint);
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault_token.to_account_info(),
                    to: ctx.accounts.player_token.to_account_info(),
                    authority: vault.to_account_info(),
                },
                &[&[VAULT_SEED, &[vault.bump]]],
            ),
            amount,
        )
    }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub admin: Pubkey,
    pub usdc_mint: Pubkey,
    /// Slot i pays `prize_amounts[i]` of `prize_mints[i]`.
    pub prize_mints: [Pubkey; 8],
    pub prize_amounts: [u64; 8],
    pub bump: u8,
}

#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Game {
    pub player: Pubkey,
    pub operator: Pubkey,
    pub player_box: u8,
    /// Prize slot revealed for box i, or `HIDDEN`.
    pub boxes: [u8; 8],
    pub phase: Phase,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Choose,
    Revealing { box_idx: u8 },
    Offer,
    Settled(Payout),
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Payout {
    /// USDC base units.
    Usdc(u64),
    /// Prize slot, paid as `prize_amounts[slot]` of `prize_mints[slot]`.
    Prize(u8),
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

/// Pure transitions. Instruction handlers only load accounts and call these.
impl Game {
    pub fn new(player: Pubkey, operator: Pubkey, player_box: u8, bump: u8) -> Result<Game> {
        require!(player_box < BOXES, DealError::InvalidBox);
        Ok(Game {
            player,
            operator,
            player_box,
            boxes: [HIDDEN; 8],
            phase: Phase::Choose,
            bump,
        })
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
            Phase::Offer | Phase::Settled(_) => return err!(DealError::WrongPhase),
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

    /// VRF callback. `box_idx` and `opened` are the request's `callback_args`;
    /// a callback whose args do not match the live request is stale.
    pub fn reveal(&mut self, randomness: [u8; 32], box_idx: u8, opened: u8) -> Result<()> {
        require!(
            self.phase == Phase::Revealing { box_idx } && self.opened() == opened,
            DealError::StaleCallback
        );
        let remaining = self.remaining();
        let rnd = u64::from_le_bytes(randomness[..8].try_into().unwrap());
        let slot = remaining[(rnd % remaining.len() as u64) as usize];
        self.boxes[box_idx as usize] = slot;
        self.phase = if box_idx == self.player_box {
            Phase::Settled(Payout::Prize(slot))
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
            Phase::Settled(Payout::Usdc(cents * USDC_PER_CENT))
        } else {
            Phase::Choose
        };
        Ok(())
    }

    pub fn payout(&self) -> Result<Payout> {
        match self.phase {
            Phase::Settled(payout) => Ok(payout),
            _ => err!(DealError::NotSettled),
        }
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
    #[msg("Game is not settled")]
    NotSettled,
    #[msg("Mint does not match the payout")]
    WrongMint,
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
pub struct StartGame<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        init,
        payer = player,
        space = 8 + Game::INIT_SPACE,
        seeds = [GAME_SEED, player.key().as_ref()],
        bump
    )]
    pub game: Account<'info, Game>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = player)]
    pub player_usdc: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = vault.usdc_mint, associated_token::authority = vault)]
    pub vault_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateGame<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    /// CHECK: the player's game PDA, handed to the delegation program.
    #[account(mut, del, seeds = [GAME_SEED, player.key().as_ref()], bump)]
    pub game: UncheckedAccount<'info>,
}

#[vrf]
#[derive(Accounts)]
pub struct OpenBox<'info> {
    #[account(mut)]
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub game: Account<'info, Game>,
    /// CHECK: the delegated VRF queue, checked by address.
    #[account(mut, address = DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct Reveal<'info> {
    #[account(mut)]
    pub game: Account<'info, Game>,
}

#[derive(Accounts)]
pub struct Answer<'info> {
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub game: Account<'info, Game>,
}

#[commit]
#[derive(Accounts)]
pub struct Finish<'info> {
    #[account(mut)]
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub game: Account<'info, Game>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        mut,
        seeds = [GAME_SEED, player.key().as_ref()],
        bump = game.bump,
        has_one = player,
        close = player
    )]
    pub game: Account<'info, Game>,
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

    fn game(player_box: u8) -> Game {
        Game::new(Pubkey::new_unique(), Pubkey::new_unique(), player_box, 255).unwrap()
    }

    /// Opens `box_idx` and reveals it with `r`, returning the revealed slot.
    fn open_reveal(g: &mut Game, box_idx: u8, r: u64) -> u8 {
        g.open(box_idx).unwrap();
        let opened = g.opened();
        g.reveal(rnd(r), box_idx, opened).unwrap();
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
        assert_eq!(g.phase, Phase::Settled(Payout::Usdc(136 * USDC_PER_CENT)));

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
        g.reveal(r, 2, 2).unwrap();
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
        assert_eq!(g.reveal(rnd(0), 0, 0).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g.payout().unwrap_err(), DealError::NotSettled.into());
        assert_eq!(g.open(8).unwrap_err(), DealError::InvalidBox.into());

        // Choose -> Revealing; a retry may move to another box.
        g.open(0).unwrap();
        assert_eq!(g.phase, Phase::Revealing { box_idx: 0 });
        g.open(0).unwrap();
        g.open(1).unwrap();
        assert_eq!(g.phase, Phase::Revealing { box_idx: 1 });
        assert_eq!(g.answer(false).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.payout().unwrap_err(), DealError::NotSettled.into());
        // The superseded request for box 0 is stale.
        assert_eq!(g.reveal(rnd(0), 0, 0).unwrap_err(), DealError::StaleCallback.into());

        // Revealing -> Choose below three opens.
        g.reveal(rnd(0), 1, 0).unwrap();
        assert_eq!(g.phase, Phase::Choose);
        assert_eq!(g.open(1).unwrap_err(), DealError::BoxAlreadyOpen.into());
        open_reveal(&mut g, 0, 0);
        assert_eq!(g.phase, Phase::Choose);

        // Revealing -> Offer at three opens.
        open_reveal(&mut g, 2, 0);
        assert_eq!(g.phase, Phase::Offer);
        assert_eq!(g.open(3).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.reveal(rnd(0), 2, 2).unwrap_err(), DealError::StaleCallback.into());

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
        assert_eq!(g.phase, Phase::Settled(Payout::Prize(slot)));
        assert_eq!(g.payout().unwrap(), Payout::Prize(slot));
        assert_eq!(g.open(7).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.answer(true).unwrap_err(), DealError::WrongPhase.into());
        assert_eq!(g.reveal(rnd(0), 4, 6).unwrap_err(), DealError::StaleCallback.into());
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
        g.reveal(rnd(3), 0, 0).unwrap();
        let after_first = g.clone();
        assert_eq!(g.reveal(rnd(4), 0, 0).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g, after_first);

        // A late callback for open N must not land on open N+1.
        g.open(1).unwrap();
        assert_eq!(g.reveal(rnd(5), 1, 0).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g.reveal(rnd(5), 0, 0).unwrap_err(), DealError::StaleCallback.into());
        assert_eq!(g.phase, Phase::Revealing { box_idx: 1 });
        g.reveal(rnd(5), 1, 1).unwrap();
    }

    #[test]
    fn deal_at_offer_pays_usdc() {
        let mut g = game(0);
        for b in 1..4 {
            open_reveal(&mut g, b, 0);
        }
        let offer = g.offer_cents().unwrap();
        g.answer(true).unwrap();
        assert_eq!(g.payout().unwrap(), Payout::Usdc(offer * USDC_PER_CENT));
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
                    g.reveal(rnd(rng.next()), box_idx, opened).unwrap();
                }
                Phase::Offer => g.answer(Some(g.opened()) == deal_at).unwrap(),
                Phase::Settled(Payout::Prize(slot)) => return PRIZE_CENTS[slot as usize],
                Phase::Settled(Payout::Usdc(units)) => return units / USDC_PER_CENT,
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

    #[test]
    fn game_account_fits_its_space() {
        let mut g = game(0);
        g.phase = Phase::Settled(Payout::Usdc(u64::MAX));
        let mut bytes = Vec::new();
        AnchorSerialize::serialize(&g, &mut bytes).unwrap();
        assert_eq!(bytes.len(), Game::INIT_SPACE);
        assert_eq!(Game::INIT_SPACE, 32 + 32 + 1 + 8 + 10 + 1);
    }
}
