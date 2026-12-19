use anchor_lang::prelude::*;

use super::offer_pct;
use crate::constants::*;
use crate::error::DealError;
use crate::payout::Payout;
use crate::seat::{Phase, Seat};

const BOARD_VECTOR: [u8; 8] = [6, 3, 5, 7, 4, 2, 1, 0];

fn rnd(n: u64) -> [u8; 32] {
    let mut r = [0u8; 32];
    r[..8].copy_from_slice(&n.to_le_bytes());
    r
}

/// A seat in its first round, with its board drawn.
pub(crate) fn game(player_box: u8) -> Seat {
    let mut s = Seat::new(Pubkey::new_unique(), Pubkey::new_unique(), 255);
    s.start(player_box, 1).unwrap();
    s.shuffle(rnd(0), 1).unwrap();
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
    assert_eq!(g.phase, Phase::Won(Payout::Usdc(136 * UNITS_PER_CENT)));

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
    assert_eq!(
        g.reveal(rnd(0), 0, 0, g.round).unwrap_err(),
        DealError::StaleCallback.into()
    );
    assert_eq!(g.settle().unwrap_err(), DealError::WrongPhase.into());
    assert_eq!(g.open(8).unwrap_err(), DealError::InvalidBox.into());

    // Choose -> Revealing; a retry keeps the box.
    g.open(1).unwrap();
    assert_eq!(g.phase, Phase::Revealing { box_idx: 1 });
    g.open(1).unwrap();
    assert_eq!(g.open(0).unwrap_err(), DealError::BoxChosen.into());
    assert_eq!(g.phase, Phase::Revealing { box_idx: 1 });
    assert_eq!(g.answer(false).unwrap_err(), DealError::WrongPhase.into());
    assert_eq!(g.settle().unwrap_err(), DealError::WrongPhase.into());
    // A callback for a box that is not being opened is stale.
    assert_eq!(
        g.reveal(rnd(0), 0, 0, g.round).unwrap_err(),
        DealError::StaleCallback.into()
    );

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
    assert_eq!(
        g.reveal(rnd(0), 2, 2, g.round).unwrap_err(),
        DealError::StaleCallback.into()
    );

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

    // The player's box settles to its prize.
    let slot = open_reveal(&mut g, 4, 1);
    assert_eq!(g.phase, Phase::Won(Payout::Prize(slot)));
    assert_eq!(g.open(7).unwrap_err(), DealError::WrongPhase.into());
    assert_eq!(g.answer(true).unwrap_err(), DealError::WrongPhase.into());
    assert_eq!(
        g.reveal(rnd(0), 4, 6, g.round).unwrap_err(),
        DealError::StaleCallback.into()
    );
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
fn final_box_can_be_swapped_until_it_is_requested() {
    let mut last_two = game(2);
    last_two.boxes = [0, 1, HIDDEN, 2, 3, 4, 5, HIDDEN];
    for (kept, other) in [(2u8, 7u8), (7, 2)] {
        let mut g = last_two.clone();
        assert_eq!(g.open(0).unwrap_err(), DealError::BoxAlreadyOpen.into());
        g.open(kept).unwrap();
        assert_eq!((g.player_box, g.opened()), (kept, 6));
        // A retry keeps the box; changing it would be a second draw.
        g.open(kept).unwrap();
        assert_eq!(g.open(other).unwrap_err(), DealError::BoxChosen.into());
        g.reveal(rnd(0), kept, 6, g.round).unwrap();
        assert_eq!(g.phase, Phase::Won(Payout::Prize(6)));
        assert_eq!(
            (g.boxes[kept as usize], g.boxes[other as usize]),
            (6, HIDDEN)
        );
        assert_eq!(g.remaining(), vec![7], "what the other box held");
    }
}

#[test]
fn duplicate_and_stale_callbacks_are_rejected() {
    let mut g = game(7);
    g.open(0).unwrap();
    // Retried request for the same open: identical args, first one wins.
    g.reveal(rnd(3), 0, 0, g.round).unwrap();
    let after_first = g.clone();
    assert_eq!(
        g.reveal(rnd(4), 0, 0, g.round).unwrap_err(),
        DealError::StaleCallback.into()
    );
    assert_eq!(g, after_first);

    // A late callback for open N must not land on open N+1.
    g.open(1).unwrap();
    assert_eq!(
        g.reveal(rnd(5), 1, 0, g.round).unwrap_err(),
        DealError::StaleCallback.into()
    );
    assert_eq!(
        g.reveal(rnd(5), 0, 0, g.round).unwrap_err(),
        DealError::StaleCallback.into()
    );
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
    assert_eq!(g.settle().unwrap(), Payout::Usdc(offer * UNITS_PER_CENT));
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

/// Plays one game, taking a deal at the offer after `deal_at` opens if given,
/// and swapping the final box half the time.
/// Returns the payout in cents.
fn play(rng: &mut Rng, deal_at: Option<u8>) -> u64 {
    let mut g = game((rng.next() % 8) as u8);
    loop {
        match g.phase {
            Phase::Choose => {
                let b = if g.opened() == FINAL_OPENED && rng.next() % 2 == 0 {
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
            Phase::Won(Payout::Usdc(units)) => return units / UNITS_PER_CENT,
            Phase::Idle | Phase::Shuffling | Phase::Settled(_) => unreachable!("round is in play"),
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
        let mean = (0..GAMES)
            .map(|_| play(&mut rng, Some(deal_at)))
            .sum::<u64>() as f64
            / GAMES as f64;
        assert!(
            mean < no_deal_mean,
            "deal at {deal_at}: {mean} vs {no_deal_mean}"
        );
        assert!(
            mean <= ENTRY_CENTS as f64 * 0.95,
            "deal at {deal_at}: {mean}"
        );
    }
}

/// Deals at the first offer, so the round is over.
pub(crate) fn finish_round(s: &mut Seat) {
    for b in 1..4 {
        open_reveal(s, b, 0);
    }
    s.answer(true).unwrap();
}

#[test]
fn the_board_is_drawn_once_per_round() {
    let mut s = Seat::new(Pubkey::new_unique(), Pubkey::new_unique(), 255);
    assert_eq!(
        s.shuffle(rnd(0), 0).unwrap_err(),
        DealError::StaleCallback.into()
    );
    s.start(3, 1).unwrap();
    assert_eq!(s.board, [HIDDEN; 8]);
    assert_eq!(
        s.shuffle(rnd(0), 2).unwrap_err(),
        DealError::StaleCallback.into()
    );
    // No callback yet: starting again asks for the same draw, for any box.
    s.start(4, 1).unwrap();
    assert_eq!((s.round, s.player_box), (1, 4));
    s.shuffle(std::array::from_fn(|i| i as u8), 1).unwrap();
    // scripts/check-fair.ts replays this same draw.
    assert_eq!((s.board, s.phase), (BOARD_VECTOR, Phase::Choose));
    let drawn = s.clone();
    assert_eq!(
        s.shuffle(rnd(9), 1).unwrap_err(),
        DealError::StaleCallback.into()
    );
    assert_eq!(s.start(4, 1).unwrap_err(), DealError::RoundNotBought.into());
    assert_eq!(s, drawn);
}

#[test]
fn every_asset_is_equally_likely_on_every_value() {
    const ROUNDS: u32 = 100_000;
    let mut rng = Rng(11);
    let mut counts = [[0u32; 8]; 8];
    for _ in 0..ROUNDS {
        let mut s = Seat::new(Pubkey::default(), Pubkey::default(), 255);
        s.start(0, 1).unwrap();
        let mut r = [0u8; 32];
        r.chunks_exact_mut(8)
            .for_each(|c| c.copy_from_slice(&rng.next().to_le_bytes()));
        s.shuffle(r, 1).unwrap();
        for (slot, &asset) in s.board.iter().enumerate() {
            counts[slot][asset as usize] += 1;
        }
    }
    for count in counts.iter().flatten() {
        let p = *count as f64 / ROUNDS as f64;
        assert!((p - 0.125).abs() < 0.005, "frequency {p}");
    }
}

#[test]
fn a_callback_from_an_earlier_round_is_stale() {
    let mut s = game(0);
    finish_round(&mut s);
    s.settle().unwrap();
    s.start(0, 2).unwrap();
    assert_eq!(s.open(1).unwrap_err(), DealError::WrongPhase.into());
    s.shuffle(rnd(0), 2).unwrap();
    s.open(1).unwrap();
    // Same box and same opened count as round 1's first open.
    assert_eq!(
        s.reveal(rnd(0), 1, 0, 1).unwrap_err(),
        DealError::StaleCallback.into()
    );
    s.reveal(rnd(0), 1, 0, 2).unwrap();
}
