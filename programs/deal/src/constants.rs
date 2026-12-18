use anchor_lang::prelude::*;

pub const PRIZE_CENTS: [u64; 8] = [1500, 900, 550, 400, 250, 100, 75, 25];
pub const ENTRY_CENTS: u64 = 500;
/// Every mint has 6 decimals, so one cent of USDC is 10^4 base units.
// ponytail: mock assets trade at $1 a token, so this prices them too. Real ones need a price each.
pub const UNITS_PER_CENT: u64 = 10_000;
pub const HIDDEN: u8 = u8::MAX;
pub const BOXES: u8 = 8;
pub const FINAL_OPENED: u8 = 6;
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
