// Devnet end-to-end: a round taking the first offer, then one with no deal to
// the end and a swapped box, on one seat against the real router, ER and ephemeral VRF oracle.
// Checks that winnings arrive without a player signature and that every draw
// passes the player's own fairness check, and prints what the
// player paid in SOL and how long the ER and the payout took to catch up.
// Run `npm run setup` first.
//
// ADMIN_KEYPAIR (default ~/.config/solana/id.json) funds a fresh player with
// SOL and test USDC. The operator is a fresh keypair that is never funded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { getAccount, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import * as deal from "../client/deal.ts";
import * as fair from "../client/fair.ts";

const adminPath = process.env.ADMIN_KEYPAIR ?? `${homedir()}/.config/solana/id.json`;
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(adminPath, "utf8"))));
const base = new Connection(process.env.BASE_RPC ?? deal.BASE_RPC, "confirmed");
const router = deal.router();
const vault = await deal.fetchVault(base);

const balance = async (owner: PublicKey, mint: PublicKey) =>
  getAccount(base, deal.ata(owner, mint)).then((a) => a.amount, () => 0n);

const player = Keypair.generate();
await deal.send(base, admin, [
  SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: player.publicKey, lamports: 100_000_000 }),
]);
const playerUsdc = await getOrCreateAssociatedTokenAccount(base, admin, vault.usdcMint, player.publicKey);
await mintTo(base, admin, vault.usdcMint, playerUsdc.address, admin, 20n * 10n ** 6n);
console.log(`player ${player.publicKey.toBase58()}`);

const seat = deal.seatPda(player.publicKey);
const operator = Keypair.generate();
const sol = (lamports: number) => (lamports / 1e9).toFixed(9);

async function playOnce(takeDeal: boolean) {
  const playerBox = Math.floor(Math.random() * deal.BOXES);
  const usdcBefore = await balance(player.publicKey, vault.usdcMint);
  const solBefore = await base.getBalance(player.publicKey);
  await deal.send(base, player, await deal.buyRoundIxs(base, player.publicKey, operator.publicKey, vault));
  const solAfterBuy = await base.getBalance(player.publicKey);
  console.log(`  buy cost the player ${sol(solBefore - solAfterBuy)} SOL`);

  const bought = Date.now();
  const fqdn = await deal.waitFor("delegation", () => deal.erEndpoint(router, seat));
  const er = deal.erConnection(fqdn);
  const { roundsBought } = (await deal.fetchLedger(base, player.publicKey))!;
  const { board } = await deal.startBoughtRound(er, operator, player.publicKey, playerBox, roundsBought);
  console.log(`  board drawn on ${fqdn} ${Date.now() - bought}ms after the buy, box ${playerBox}`);
  console.log(`  ${board.map((asset, slot) => `${deal.ASSETS[asset]} ${deal.PRIZE_CENTS[slot]}c`).join(", ")}`);

  let requestedAt = 0;
  let pending: number | undefined;
  let payout: deal.Payout | undefined;
  while (!payout) {
    const g = (await deal.fetchSeat(er, player.publicKey))!;
    const phase = g.phase;
    if (phase.kind === "Won") {
      payout = phase.payout;
      assert.equal(g.playerBox === playerBox, takeDeal, "no deal to the end swaps the box");
    } else if (phase.kind === "Offer") {
      console.log(`  offer ${deal.offerCents(g)}c after ${deal.opened(g)} opens: ${takeDeal ? "deal" : "no deal"}`);
      await deal.send(er, operator, [deal.answer(operator.publicKey, player.publicKey, takeDeal)]);
    } else if (phase.kind === "Choose") {
      // With two boxes left this opens the other one, which swaps.
      const next = g.boxes.findIndex((s, i) => s === deal.HIDDEN && i !== g.playerBox);
      await deal.send(er, operator, [deal.openBox(operator.publicKey, player.publicKey, next)]);
      [pending, requestedAt] = [next, Date.now()];
    } else if (Date.now() - requestedAt > deal.VRF_RETRY_MS && pending !== undefined) {
      console.log(`  no callback for box ${pending} after ${deal.VRF_RETRY_MS}ms, re-requesting`);
      await deal.send(er, operator, [deal.openBox(operator.publicKey, player.publicKey, pending)]);
      requestedAt = Date.now();
    } else {
      await new Promise((res) => setTimeout(res, 300));
    }
  }

  const mint = deal.payoutMint(payout, board, vault);
  const amount = BigInt(deal.payoutCents(payout)) * deal.UNITS_PER_CENT;
  const before = await balance(player.publicKey, mint);
  const escrowBefore = await base.getBalance(deal.escrowPda(player.publicKey));
  const settledAt = Date.now();
  await deal.send(er, operator, [deal.settle(operator.publicKey, player.publicKey, vault.validator)]);
  const ledger = await deal.waitFor("the payout", async () => {
    const l = await deal.fetchLedger(base, player.publicKey);
    return l && l.roundsPaid === l.roundsBought ? l : undefined;
  });
  const escrowSpent = escrowBefore - (await base.getBalance(deal.escrowPda(player.publicKey)));
  console.log(`  paid ${deal.payoutCents(payout)}c ${Date.now() - settledAt}ms after settle, escrow spent ${sol(escrowSpent)} SOL`);
  assert.equal(await balance(player.publicKey, mint), before + amount, "the payout arrived");
  assert.equal(await base.getBalance(player.publicKey), solAfterBuy, "the payout cost the wallet nothing");
  const entry = BigInt(deal.ENTRY_CENTS) * deal.UNITS_PER_CENT;
  const usdcWon = mint.equals(vault.usdcMint) ? amount : 0n;
  assert.equal(await balance(player.publicKey, vault.usdcMint), usdcBefore - entry + usdcWon);
  assert.equal(await base.getBalance(operator.publicKey), 0, "operator never held lamports");
  assert.equal(payout.kind, takeDeal ? "Usdc" : "Prize");
  const [latest] = await deal.recentRounds(base, player.publicKey);
  assert.equal(latest?.round, ledger.roundsPaid, "the round is in the history");
  assert.deepEqual(latest.board, board);
  const draws = await fair.fetchDraws(er, player.publicKey, latest.round);
  const checks = fair.checkRound(latest, draws, await fair.fetchOracleKey(base));
  assert.ok(checks.every((c) => c.ok), "every draw is the oracle's and gave the recorded result");
  console.log(`  ${checks.length} draws proven fair`);
}

for (const takeDeal of [true, false]) {
  console.log(takeDeal ? "round 1: deal at the first offer" : "round 2: no deal to the end");
  await playOnce(takeDeal);
}
console.log("e2e passed");
process.exit(0);
