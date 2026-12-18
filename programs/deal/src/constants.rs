use anchor_lang::prelude::*;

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
