// Devnet faucet: a wallet holding SOL and test USDC that the app gives each
// new player once (see app/api/faucet.ts). Creates faucet.keypair.json on first
// run and tops it up from ADMIN_KEYPAIR. Vercel's FAUCET_KEY env var holds
// that file's contents; app/api/faucet.ts signs with it.
//
//   npm run faucet            FAUCET_SOL=1.5 FAUCET_USDC=1000000 by default
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import * as deal from "../client/deal.ts";
import { FAUCET_LAMPORTS } from "../app/api/faucet.ts";

const load = (path: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
const admin = load(process.env.ADMIN_KEYPAIR ?? "admin.keypair.json");
if (!existsSync("faucet.keypair.json")) writeFileSync("faucet.keypair.json", JSON.stringify([...Keypair.generate().secretKey]));
const faucet = load("faucet.keypair.json");

const conn = new Connection(process.env.BASE_RPC ?? deal.BASE_RPC, "confirmed");
const vault = await deal.fetchVault(conn);

const solTarget = Math.round(Number(process.env.FAUCET_SOL ?? 1.5) * LAMPORTS_PER_SOL);
const sol = await conn.getBalance(faucet.publicKey);
if (sol < solTarget) {
  await deal.send(conn, admin, [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: faucet.publicKey, lamports: solTarget - sol })]);
}

const usdcTarget = BigInt(process.env.FAUCET_USDC ?? 1_000_000) * 10n ** BigInt(deal.DECIMALS);
const account = await getOrCreateAssociatedTokenAccount(conn, admin, vault.usdcMint, faucet.publicKey);
if (account.amount < usdcTarget) await mintTo(conn, admin, vault.usdcMint, account.address, admin, usdcTarget - account.amount);

// Each claim also pays the player's USDC account rent and the fee.
const perClaim = FAUCET_LAMPORTS + (await conn.getMinimumBalanceForRentExemption(165)) + 5_000;
const claims = Math.floor((await conn.getBalance(faucet.publicKey)) / perClaim);
console.log(`faucet ${faucet.publicKey.toBase58()}: enough SOL for ${claims} claims. Set Vercel's FAUCET_KEY to faucet.keypair.json.`);
