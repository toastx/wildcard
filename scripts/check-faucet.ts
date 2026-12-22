// A fresh wallet gets 50 USDC and the SOL once, and a second claim fails.
// Needs faucet.keypair.json from `npm run faucet`. Returns the SOL after.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Connection, Keypair, SystemProgram } from "@solana/web3.js";
import * as deal from "../client/deal.ts";
import { FAUCET_LAMPORTS, FAUCET_USDC, USDC_MINT, ata, faucetIxs } from "../app/api/faucet.ts";

const faucet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync("faucet.keypair.json", "utf8"))));
const conn = new Connection(process.env.BASE_RPC ?? deal.BASE_RPC, "confirmed");
assert.ok((await deal.fetchVault(conn)).usdcMint.equals(USDC_MINT), "app/api/faucet.ts has the wrong USDC mint");
const wallet = Keypair.generate();
const player = wallet.publicKey;

await deal.send(conn, faucet, faucetIxs(faucet.publicKey, player));
const usdc = await conn.getTokenAccountBalance(ata(player));
assert.equal(BigInt(usdc.value.amount), FAUCET_USDC);
assert.equal(await conn.getBalance(player), FAUCET_LAMPORTS);
await assert.rejects(deal.send(conn, faucet, faucetIxs(faucet.publicKey, player)), "a second claim must fail");
await deal.send(conn, wallet, [SystemProgram.transfer({ fromPubkey: player, toPubkey: faucet.publicKey, lamports: FAUCET_LAMPORTS - 5_000 })]);
console.log("faucet ok");
