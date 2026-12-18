// Checks that the operator key derived from a wallet signature is the same on
// every device: same wallet and player give the same key, another player does not.
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import nacl from "tweetnacl";
import * as deal from "../client/deal.ts";

const wallet = Keypair.fromSeed(new Uint8Array(32).fill(7));
const other = Keypair.fromSeed(new Uint8Array(32).fill(9));
const sign = (kp: Keypair) => nacl.sign.detached(deal.operatorMessage(kp.publicKey), kp.secretKey);

const first = sign(wallet);
const second = sign(wallet);
assert.deepEqual(first, second, "signatures of the same message differ");
const key = deal.operatorFromSignature(first).publicKey;
assert.ok(key.equals(deal.operatorFromSignature(second).publicKey), "same signature gave different keys");
assert.ok(!key.equals(deal.operatorFromSignature(sign(other)).publicKey), "different players gave the same key");

const text = new TextDecoder().decode(deal.operatorMessage(wallet.publicKey));
assert.ok(text.includes(deal.seatPda(wallet.publicKey).toBase58()), "message is missing the seat PDA");
assert.ok(text.includes(wallet.publicKey.toBase58()), "message is missing the player");
assert.ok(text.includes(deal.PROGRAM_ID.toBase58()), "message is missing the program id");

console.log(`operator ${key.toBase58()} is stable for player ${wallet.publicKey.toBase58()}`);
