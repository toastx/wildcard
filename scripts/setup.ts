// Devnet setup: mock USDC plus seven mock asset mints, init_vault, a funded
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
const TEST_USDC_PER_WALLET = 100n * 10n ** BigInt(deal.DECIMALS);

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
  const usdc = await createMint(conn, admin, admin.publicKey, null, deal.DECIMALS);
  const assets: PublicKey[] = [];
  for (const name of deal.ASSETS) {
    assets.push(name === "USDC" ? usdc : await createMint(conn, admin, admin.publicKey, null, deal.DECIMALS));
    console.log(`mint ${name}: ${assets.at(-1)!.toBase58()}`);
  }
  const validator = process.env.VALIDATOR ? new PublicKey(process.env.VALIDATOR) : await deal.closestValidator(deal.router());
  await deal.send(conn, admin, [deal.initVault(admin.publicKey, validator, usdc, assets)]);
  vault = await deal.fetchVault(conn);
}
console.log(`vault ${deal.vaultPda().toBase58()}, USDC mint ${vault.usdcMint.toBase58()}, validator ${vault.validator.toBase58()}`);

// Any asset can carry the largest prize, and a deal never exceeds it.
const maxPayout = BigInt(Math.max(...deal.PRIZE_CENTS)) * deal.UNITS_PER_CENT;
for (const mint of vault.assetMints) await fund(mint, deal.vaultPda(), GAMES * maxPayout);
for (const wallet of wallets) {
  await fund(vault.usdcMint, wallet, TEST_USDC_PER_WALLET);
  console.log(`test USDC -> ${wallet.toBase58()}`);
}
