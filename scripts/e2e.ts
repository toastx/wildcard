// Devnet end-to-end (spec verification step 3): a full game taking the
// first offer, then one with no deal to the end, against the real router,
// ER and ephemeral VRF oracle. Checks base token balances and that each
// Game is closed after claim. Run `npm run setup` first.
//
// ADMIN_KEYPAIR (default ~/.config/solana/id.json) funds a fresh player with
// SOL and test USDC. The operator is a fresh keypair that is never funded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { getAccount, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import * as deal from "../client/deal.ts";

/** Re-send open_box after this long in Revealing: the spec's timeout retry. */
const VRF_RETRY_MS = 20_000;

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

async function playOnce(takeDeal: boolean) {
  const operator = Keypair.generate();
  const playerBox = Math.floor(Math.random() * deal.BOXES);
  const game = deal.gamePda(player.publicKey);
  const validator = await deal.closestValidator(router);
  const usdcBefore = await balance(player.publicKey, vault.usdcMint);

  // One base transaction: start_game then delegate_game.
  await deal.send(base, player, [
    deal.startGame(player.publicKey, vault.usdcMint, operator.publicKey, playerBox),
    deal.delegateGame(player.publicKey, validator),
  ]);
  const fqdn = await deal.waitFor("delegation", () => deal.erEndpoint(router, game));
  const er = deal.erConnection(fqdn);
  console.log(`  delegated to ${validator.toBase58()} at ${fqdn}, box ${playerBox}`);

  let requestedAt = 0;
  let pending: number | undefined;
  for (;;) {
    const g = await deal.waitFor("game on the ER", () => deal.fetchGame(er, player.publicKey));
    const phase = g.phase;
    if (phase.kind === "Settled") {
      console.log(`  settled: ${JSON.stringify(phase.payout, (_, v) => (typeof v === "bigint" ? `${v}` : v))}`);
      break;
    }
    if (phase.kind === "Offer") {
      console.log(`  offer ${deal.offerCents(g)}c after ${deal.opened(g)} opens: ${takeDeal ? "deal" : "no deal"}`);
      await deal.send(er, operator, [deal.answer(operator.publicKey, player.publicKey, takeDeal)]);
    } else if (phase.kind === "Choose") {
      const next = deal.forcedBox(g) ?? g.boxes.findIndex((s, i) => s === deal.HIDDEN && i !== g.playerBox);
      await deal.send(er, operator, [deal.openBox(operator.publicKey, player.publicKey, next)]);
      [pending, requestedAt] = [next, Date.now()];
    } else if (Date.now() - requestedAt > VRF_RETRY_MS && pending === phase.boxIdx) {
      console.log(`  no callback for box ${pending} after ${VRF_RETRY_MS}ms, re-requesting`);
      await deal.send(er, operator, [deal.openBox(operator.publicKey, player.publicKey, pending)]);
      requestedAt = Date.now();
    } else {
      await new Promise((res) => setTimeout(res, 300));
    }
  }

  const settled = (await deal.fetchGame(er, player.publicKey))!;
  assert.equal(settled.phase.kind, "Settled");
  const payout = (settled.phase as { kind: "Settled"; payout: deal.Payout }).payout;
  await deal.send(er, operator, [deal.finish(operator.publicKey, player.publicKey)]);
  await deal.waitFor("undelegation on base", async () =>
    (await base.getAccountInfo(game))?.owner.equals(deal.PROGRAM_ID) || undefined,
  );

  const mint = deal.payoutMint(payout, vault);
  const amount = payout.kind === "Usdc" ? payout.amount : vault.prizeAmounts[payout.slot];
  const before = await balance(player.publicKey, mint);
  await deal.send(base, player, [deal.claim(player.publicKey, mint)]);
  assert.equal(await balance(player.publicKey, mint), before + amount, "claim pays the payout");
  assert.equal(await base.getAccountInfo(game), null, "claim closes the game");
  const entry = BigInt(deal.ENTRY_CENTS) * deal.USDC_PER_CENT;
  const usdcWon = payout.kind === "Usdc" ? payout.amount : 0n;
  assert.equal(await balance(player.publicKey, vault.usdcMint), usdcBefore - entry + usdcWon);
  assert.equal(await base.getBalance(operator.publicKey), 0, "operator never held lamports");
  assert.equal(payout.kind, takeDeal ? "Usdc" : "Prize");
}

for (const takeDeal of [true, false]) {
  console.log(takeDeal ? "game 1: deal at the first offer" : "game 2: no deal to the end");
  await playOnce(takeDeal);
}
console.log("e2e passed");
