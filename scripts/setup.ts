// Devnet setup: mock USDC plus eight mock asset mints, init_vault, a funded
// vault, and test USDC for each wallet passed on the command line.
//
//   npm run setup -- [wallet ...]
//
// ADMIN_KEYPAIR (default ~/.config/solana/id.json) pays and holds every mint
// authority. VALIDATOR (default: the router's closest) is the only ER validator
// seats delegate to. Rerunning skips what exists and only tops up and mints.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import * as deal from "../client/deal.ts";

/** Games the vault can pay at the worst case before the admin must top it up. */
const GAMES = 100n;
const TEST_USDC_PER_WALLET = 100n * 10n ** BigInt(deal.USDC_DECIMALS);
/** Each prize mint is a dollar-denominated mock asset: slot i pays PRIZE_CENTS[i] worth. */
const PRIZE_AMOUNTS = deal.PRIZE_CENTS.map((c) => BigInt(c) * deal.USDC_PER_CENT);

const adminPath = process.env.ADMIN_KEYPAIR ?? `${homedir()}/.config/solana/id.json`;
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(adminPath, "utf8"))));

async function fund(mint: PublicKey, owner: PublicKey, target: bigint) {
  const account = await getOrCreateAssociatedTokenAccount(conn, admin, mint, owner, true);
  if (account.amount < target) await mintTo(conn, admin, mint, account.address, admin, target - account.amount);
}

const conn = new Connection(process.env.BASE_RPC ?? deal.BASE_RPC, "confirmed");
const wallets = process.argv.slice(2).map((w) => new PublicKey(w));

let vault = await deal.fetchVault(conn).catch(() => undefined);
if (!vault) {
  const usdc = await createMint(conn, admin, admin.publicKey, null, deal.USDC_DECIMALS);
  const prizes: PublicKey[] = [];
  for (const name of deal.PRIZE_NAMES) {
    prizes.push(await createMint(conn, admin, admin.publicKey, null, deal.USDC_DECIMALS));
    console.log(`mint ${name}: ${prizes.at(-1)!.toBase58()}`);
  }
  const validator = process.env.VALIDATOR ? new PublicKey(process.env.VALIDATOR) : await deal.closestValidator(deal.router());
  await deal.send(conn, admin, [deal.initVault(admin.publicKey, validator, usdc, prizes, PRIZE_AMOUNTS)]);
  vault = await deal.fetchVault(conn);
}
console.log(`vault ${deal.vaultPda().toBase58()}, USDC mint ${vault.usdcMint.toBase58()}, validator ${vault.validator.toBase58()}`);

// Worst case per game: a deal never exceeds the largest prize's value.
const maxPayout = BigInt(Math.max(...deal.PRIZE_CENTS)) * deal.USDC_PER_CENT;
await fund(vault.usdcMint, deal.vaultPda(), GAMES * maxPayout);
for (let i = 0; i < 8; i++) {
  await fund(vault.prizeMints[i], deal.vaultPda(), GAMES * vault.prizeAmounts[i]);
}
for (const wallet of wallets) {
  await fund(vault.usdcMint, wallet, TEST_USDC_PER_WALLET);
  console.log(`test USDC -> ${wallet.toBase58()}`);
}
