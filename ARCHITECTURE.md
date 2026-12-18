# Deal or No Deal on MagicBlock

## Goal

A solo "Deal or No Deal" against a banker program on devnet. Pay 5 mock USDC, pick 1 of 8 boxes, open 3/2/1 with an offer after each round of opens. Each reveal is a VRF draw from the prizes still left, so nothing hidden sits onchain and no private rollup is needed. Play runs free and fast on an Ephemeral Rollup (ER), and winnings arrive without a second wallet approval.

One Anchor program (one file), one Vite page, one setup script.

## Decisions

- One long-lived `Seat` per player, opened and paid for by that player. No shared tables or pools, so no player waits on another's transactions.
- Each round is bought on base with 5 USDC: one wallet approval per round. USDC never moves on the ER.
- A deal pays the offer in mock USDC. No deal pays the asset in your box (mock NVDAx, AAPLx, ...) at a fixed amount.
- Payout is a Magic Action attached to the round's commit. `claim` remains only for a commit whose action was dropped.
- The seat stays delegated for 25 rounds. The buy after that delegates it again.

Rejected:

- A new account per game. Each delegation costs about 0.003 SOL, so it charged that every game.
- One table account holding many seats. The ER runs writes to one account one at a time, so players would queue behind each other.
- Pooling several light players per seat. It saved about 0.0017 SOL per light player and needed slot assignment, promotion and draining.
- A house fee payer. The seat pays its own fees from SOL its player put in.
- PER (nothing is hidden), a pricing oracle (prize values are fixed mock USD), and a leaderboard.

## Accounts

```rust
struct Vault {                 // ["vault"], base only
    admin: Pubkey,
    validator: Pubkey,         // the only validator seats delegate to: its commits decide payouts
    usdc_mint: Pubkey,
    prize_mints: [Pubkey; 8],  // slot i pays prize_amounts[i] of prize_mints[i]
    prize_amounts: [u64; 8],
    bump: u8,
}
struct Seat {                  // ["seat", player], 96 bytes
    player: Pubkey,
    operator: Pubkey,          // signs ER transactions
    round: u32,                // rounds started
    player_box: u8,
    boxes: [u8; 8],            // prize slot revealed for box i, or HIDDEN
    phase: Phase,
    bump: u8,
}
struct Ledger {                // ["ledger", player], 25 bytes, base only
    rounds_bought: u32,
    rounds_paid: u32,
    won_cents: u64,
    bump: u8,
}
enum Phase { Idle, Choose, Revealing { box_idx: u8 }, Offer, Won(Payout), Settled(Payout) }
enum Payout { Usdc(u64 /* base units */), Prize(u8 /* slot */) }
```

- **Escrow**: `["balance", seat, 255]` under the Delegation Program, a plain system account. It holds the player's SOL for opening prize token accounts.
- **Operator**: a key derived from the wallet's signature over a fixed message naming the program, seat and player. Any device with the wallet rebuilds it, so a round can be resumed anywhere. The browser saves a copy to avoid signing again.

Derived, not stored: `opened` (revealed boxes other than the player's), `remaining` (slots not in `boxes`), `offer_pct` (`3 => 80, 5 => 90, 6 => 95`), and `offer = pct * sum(remaining) / (100 * remaining.len())` in cents.

## Instructions

| Ix | Layer | Signer | Does |
|---|---|---|---|
| `init_vault(validator, prize_mints, prize_amounts)` | base | admin | creates Vault |
| `open_seat(operator)` | base | player | creates Seat |
| `delegate_seat` | base | player | tops the seat up to rent + 0.00025 SOL, delegates it to `vault.validator` |
| `buy_round` | base | player | requires `rounds_bought == rounds_paid`; takes 5 USDC; `rounds_bought += 1` |
| `start_round(player_box)` | ER | operator | requires `ledger.rounds_bought == seat.round + 1`; resets the boxes |
| `open_box(box)` | ER | operator | `Choose`/`Revealing` to `Revealing{box}`; requests VRF |
| `reveal(randomness, box, opened, round)` | ER | VRF | slot = `remaining[rnd % len]`; then `Won`, `Offer` or `Choose` |
| `answer(deal)` | ER | operator | deal gives `Won(Usdc(offer))`; no deal gives `Choose` |
| `settle` | ER | operator | `Won` to `Settled`; commits the seat with `pay_out` attached; on every 25th round also undelegates |
| `pay_out` (`#[action]`) | base | escrow | pays the round; the escrow pays rent for a missing token account |
| `claim` | base | player | the same payment, signed by the player |

A buy is one transaction: `open_seat` and `delegate_seat` when needed, `buy_round`, and a SOL transfer to the escrow when it holds less than one token account's rent. The largest, at sign-up, is 651 bytes.

`open_box` rules: not the player's box until six others are open, then only the player's box. Calling it again while `Revealing` asks VRF again; the first matching callback wins.

## Why the money is right

- **Bought once.** `buy_round` refuses a second round until the last is paid, and `start_round` needs exactly one more round bought than started. The ER reads the Ledger as a read-only copy; if that copy is behind, `start_round` fails and the client retries.
- **Paid once.** Payment requires a `Settled` seat whose `round == rounds_paid + 1`, then advances `rounds_paid`.
- **Only real state pays.** On base, a delegated seat is owned by the Delegation Program, which writes only commits from the validator pinned in the Vault.
- **Only our action pays.** `pay_out` needs the escrow's signature, which only the Delegation Program can give, and the escrow's authority is the seat PDA, which only this program signs for.
- **Callbacks match their open.** Each carries `[box, opened, round]`, so a late one cannot land on another open or on a later round of the same seat.
- **A dropped payout is recoverable.** If `pay_out` fails, MagicBlock retries the commit without it. The round stays unpaid on the Ledger and `claim` pays it. The app offers this after 30 seconds.

## What a player pays in SOL

| When | Item | SOL |
|---|---|---|
| First round | Seat rent | 0.000577 |
| | Delegation deposit | 0.003125 |
| | Ledger rent | 0.000394 |
| | Action fees for 25 rounds | 0.000250 |
| | Escrow: its rent + one token account | 0.000330 + 0.000754 |
| | Transaction | 0.000005 |
| | **Total** | **0.005435** |
| Every round | Transaction | 0.000005 |
| After a win that opened a token account | Escrow refill, at most 8 times | 0.000754 |
| Every 25 rounds | New deposit + action fees | 0.003375 |

Measured on devnet on 2026-12-18 with `npm run e2e`: the first round cost the player 0.005434890 SOL and the second 0.000005, each settle took 0.00001 from the seat, and a new token account took 0.000754475 from the escrow. Rounds started 0.7 to 1.5 seconds after the buy, and payouts landed about 1.5 seconds after `settle`. The renewal after 25 rounds has run only on MagicSVM.

## Devnet deployment

- Program `4Heg3s7AmUKonSac1pSm9KTWxZeJcWWZFRcxznYp9f6s`, vault `HD7LjVLVnCNcr4Py66aNCAFNXKSjjnwfycVPtWxaLgQi`
- Validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57` (devnet-as)
- Admin and upgrade authority `Axht7KqiZR2shTCUBHmJcUapt5wZAVREEhEFBxeP4V69`. Scripts read its key from `ADMIN_KEYPAIR=admin.keypair.json`, which git ignores.

## Game economics

- A box is worth $4.75 on average against a $5 entry, so the house edge is at least 5%.
- Every offer is at most 95% of the remaining average, and playing on is worth exactly that average, so taking a deal only raises the edge.
- The house loses at most $10 on a round. Seed the vault with enough of each prize.

## Verification

1. `cargo test -p deal`: game rules, buy/start/pay checks, and two 100k-game simulations.
2. `scripts/test-sbf.sh`: builds the program and plays full rounds on MagicSVM, including 26 in a row across a re-delegation.
3. `npm run idl && npm run check:client && npm run check:operator`, `npm run typecheck`, `cd app && npm run build`.
4. Devnet, after deploying and `npm run setup`: `npm run e2e` plays both endings and prints real SOL costs and delays.

MagicSVM does not charge MagicBlock fees, limit commits, or drop failed actions, so only step 4 covers those.

## Skipped

- Closing a seat to recover its rent.
- Vault liability tracking. A payout the vault cannot cover stays owed, and the player cannot buy again until it is refilled and collected.
- Leaderboard. Every paid round emits `RoundPaid`, which is enough to build one.
