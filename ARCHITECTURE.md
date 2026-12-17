# Deal or No Deal on MagicBlock

## Goal

A solo "Deal or No Deal" against a banker program on devnet. Pay 5 mock USDC, pick 1 of 8 boxes, open 3/2/1 with an offer after each round. Each reveal is a VRF draw from the prizes still left, so nothing hidden sits onchain and no private rollup is needed. Opens run free and fast on an Ephemeral Rollup (ER).

Smallest version: one Anchor program (one file), one Vite page, one setup script.

## Decisions

- Daily leaderboard: cut. A shared layout leaks on the first open unless it is hidden.
- Payout: deal pays the offer in mock USDC. No deal pays the asset in your box (mock NVDAx, AAPLx, ...) at a fixed amount.
- ER + VRF (ephemeral queue, fee-exempt) for the open/offer loop. Vault and token custody stay on base. One commit-and-undelegate per game, then a base `claim`.

Rejected:

- PER. Nothing is hidden.
- Session keys. A burner `operator` pubkey stored in the game covers it, since ER transactions are fee-free.
- Magic Actions for auto-payout. Retry and strip semantics add reconciliation work. An explicit `claim` is idempotent because it closes the game.
- Pricing oracle. Prize values are fixed mock USD.

## Data shapes

```rust
const PRIZE_CENTS: [u64; 8] = [1500, 900, 550, 400, 250, 100, 75, 25]; // sum 3800, avg $4.75
const ENTRY_CENTS: u64 = 500;
const HIDDEN: u8 = u8::MAX;

#[account]
struct Vault {                 // PDA ["vault"], base only, never delegated
    admin: Pubkey,
    usdc_mint: Pubkey,
    prize_mints: [Pubkey; 8],  // slot i pays prize_amounts[i] of prize_mints[i]
    prize_amounts: [u64; 8],
    bump: u8,
}

#[account]
struct Game {                  // PDA ["game", player], one live game per player
    player: Pubkey,
    operator: Pubkey,          // burner key that signs ER txs
    player_box: u8,
    boxes: [u8; 8],            // prize slot revealed for box i, or HIDDEN
    phase: Phase,
    bump: u8,
}

enum Phase { Choose, Revealing { box_idx: u8 }, Offer, Settled(Payout) }
enum Payout { Usdc(u64 /* base units */), Prize(u8 /* slot */) }
```

Derived, not stored:

- `opened` = revealed boxes other than the player's box
- `remaining` = slots not in `boxes`
- `offer_pct` = `match opened { 3 => 80, 5 => 90, 6 => 95 }`
- `offer` = `pct * sum(remaining) / (100 * remaining.len())`, in cents; USDC base units = cents * 10^4 (6 decimals)

## Instructions

| # | Ix | Layer | Signer | Transition |
|---|---|---|---|---|
| 1 | `init_vault(prize_mints, prize_amounts)` | base | admin | creates Vault; script mints and funds vault ATAs |
| 2 | `start_game(operator, player_box)` + `delegate_game` (same tx) | base | player | 5 USDC player to vault ATA; Game = `Choose`; delegate Game |
| 3 | `open_box(box)` `#[vrf]` | ER | operator | `Choose`/`Revealing` to `Revealing{box}`; VRF request on `DEFAULT_EPHEMERAL_QUEUE`, callback accounts `[game]`, `callback_args = [box, opened]` |
| 4 | `reveal(randomness, box, opened)` `#[vrf_callback]` | ER | VRF | requires `Revealing{box}` and the current `opened`. Slot = `remaining[rnd % len]`. `box == player_box` gives `Settled(Prize(slot))`; `opened` in {3,5,6} gives `Offer`; else `Choose` |
| 5 | `answer(deal: bool)` | ER | operator | `Offer`: deal gives `Settled(Usdc(offer))`; no deal gives `Choose` |
| 6 | `finish` `#[commit]` | ER | operator | requires `Settled`; commit-and-undelegate Game |
| 7 | `claim` | base | player | requires `Settled`; pays from vault ATA to player ATA (init_if_needed); closes Game |

`open_box` rules:

- `box != player_box` until `opened == 6`.
- `box == player_box` only when `opened == 6`. That is the final no-deal reveal and reuses step 4.
- Re-calling while `Revealing` re-requests VRF (timeout retry). The first matching callback wins; later ones fail the check.

Uniform draw from the remaining slots at each open gives the same distribution as sealing all 8 at start, including the player's box.

## Amendment: bind each callback to its open

The original spec checked only `phase == Revealing`. A late callback for open N could then land after open N+1 started and be applied to it. The draw stays uniform, so this is not exploitable, but it breaks "one request, one permitted callback" from the MagicBlock VRF guide. Passing `[box, opened]` as `callback_args` and checking both in `reveal` rejects stale callbacks while keeping same-open retries (a retry has the same args, so whichever lands first wins). No new stored field.

## Economics (shown on screen)

- EV of the box = $4.75 against a $5 entry, so the house edge is at least 5%.
- Every offer is at most 95% of the remaining average, and continuing has EV equal to that average (a martingale), so taking any deal only raises the edge.
- Worst case per game is $10 net ($15 prize minus $5 entry). Seed the vault with N times max-prize assets.
- UI panel: each remaining prize with probability `1/n`, remaining average, current offer %, offer $, vault balance.

## Files

- `programs/deal/src/lib.rs`: everything above plus `#[cfg(test)]` pure-logic tests (offer math, remaining draw, transition table, 100k-game always-no-deal sim asserting mean 3800 cents within 1%).
- `programs/deal/Cargo.toml`: `anchor-lang >= 1.2.2`, `ephemeral-rollups-sdk = { version = "0.20.1", features = ["anchor", "vrf"] }`. Not 0.20.0: `#[vrf]` breaks there.
- `scripts/setup.ts`: mock USDC + 8 mock asset mints, `init_vault`, fund vault ATAs, airdrop test USDC.
- `app/`: Vite + React + wallet-adapter + `@magicblock-labs/ephemeral-rollups-sdk@0.20.1`, one `App.tsx`. Burner keypair in localStorage keyed by game PDA. Base connection for steps 2 and 7; router `getDelegationStatus` to the ER fqdn for steps 3-6. Subscribe to Game on the ER. Offer modal. Odds/edge panel mirroring the offer formula for display only.

References: `magicblock-engine-examples/rewards-delegated-vrf/anchor` (scoped VRF, `#[vrf_callback]`, `_const` request) and `anchor-counter` (delegate/commit). Do not copy `roll-dice` or `gachapon` callbacks; they use the legacy identity.

## Skipped

- Vault liability tracking. Claim fails if the vault is short; admin mints more on devnet. Add with real assets.
- Leaderboard. Add a per-day `["day", n, player]` best-result PDA written in `claim` when wanted.
- Abandoned games stay delegated. The player resumes them; the PDA is per player.

## Verification

1. `cargo test -p deal`: pure logic plus the EV sim (edge at least 5%).
2. MagicSVM test: start, delegate, 6 opens with `set_vrf_randomness`, deal at round 1 and no deal to the end, finish, claim. Assert token balances for both payouts, a duplicate or stale callback rejected, and an open of the player box before 6 rejected.
3. Devnet e2e (`scripts/e2e.ts`): real ephemeral VRF oracle and router fqdn, a full game in both modes, then check base ATA balances and that Game is closed.
4. Manual: play in the browser; no wallet popups between start and claim.
