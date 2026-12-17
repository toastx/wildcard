// Checks client/deal.ts against idl/deal.json, the IDL the program prints
// (npm run idl). Fails on any drift in discriminators, account order,
// signer/writable flags, arg byte length, or account field order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, type TransactionInstruction } from "@solana/web3.js";
import * as deal from "../client/deal.ts";

type IdlType = string | { array: [IdlType, number] } | { defined: { name: string } } | { vec: IdlType };
interface IdlIx {
  name: string;
  discriminator: number[];
  accounts: { name: string; writable?: boolean; signer?: boolean }[];
  args: { name: string; type: IdlType }[];
}
const idl = JSON.parse(readFileSync(new URL("../idl/deal.json", import.meta.url), "utf8"));

const size = (t: IdlType): number => {
  if (typeof t === "string") return { u8: 1, bool: 1, u64: 8, pubkey: 32 }[t] ?? NaN;
  if ("array" in t) return size(t.array[0]) * t.array[1];
  return NaN;
};

const k = () => Keypair.generate().publicKey;
const built: Record<string, { ix: TransactionInstruction; remaining: number }> = {
  init_vault: { ix: deal.initVault(k(), k(), Array.from({ length: 8 }, k), Array(8).fill(1n)), remaining: 0 },
  start_game: { ix: deal.startGame(k(), k(), k(), 3), remaining: 0 },
  delegate_game: { ix: deal.delegateGame(k(), k()), remaining: 1 },
  open_box: { ix: deal.openBox(k(), k(), 1), remaining: 0 },
  answer: { ix: deal.answer(k(), k(), true), remaining: 0 },
  finish: { ix: deal.finish(k(), k()), remaining: 0 },
  claim: { ix: deal.claim(k(), k()), remaining: 0 },
};
// Called by the VRF program or the delegation program, never by this client.
const notClientCalled = new Set(["reveal", "process_undelegation"]);

for (const ixDef of idl.instructions as IdlIx[]) {
  if (notClientCalled.has(ixDef.name)) continue;
  const entry = built[ixDef.name];
  assert.ok(entry, `client has no builder for ${ixDef.name}`);
  const { ix, remaining } = entry;
  assert.deepEqual([...ix.data.subarray(0, 8)], ixDef.discriminator, `${ixDef.name} discriminator`);
  const argBytes = ixDef.args.reduce((n, a) => n + size(a.type), 0);
  assert.equal(ix.data.length - 8, argBytes, `${ixDef.name} arg length`);
  assert.equal(ix.keys.length, ixDef.accounts.length + remaining, `${ixDef.name} account count`);
  ixDef.accounts.forEach((a, i) => {
    const meta = ix.keys[i];
    assert.equal(meta.isWritable, !!a.writable, `${ixDef.name}.${a.name} writable`);
    assert.equal(meta.isSigner, !!a.signer, `${ixDef.name}.${a.name} signer`);
  });
}
assert.deepEqual(Object.keys(built).sort(), (idl.instructions as IdlIx[]).map((i) => i.name).filter((n) => !notClientCalled.has(n)).sort());

for (const acc of idl.accounts as { name: string; discriminator: number[] }[]) {
  const name = acc.name.replace(/^deal::/, "");
  assert.deepEqual([...deal.discriminator("account", name)], acc.discriminator, `${name} account discriminator`);
}

// decodeGame/decodeVault read fixed offsets; pin the field order they assume.
const fields = (name: string) =>
  idl.types.find((t: { name: string }) => t.name === `deal::${name}`).type.fields.map((f: { name: string }) => f.name);
assert.deepEqual(fields("Game"), ["player", "operator", "player_box", "boxes", "phase", "bump"]);
assert.deepEqual(fields("Vault"), ["admin", "usdc_mint", "prize_mints", "prize_amounts", "bump"]);
const variants = (name: string) =>
  idl.types.find((t: { name: string }) => t.name === `deal::${name}`).type.variants.map((v: { name: string }) => v.name);
assert.deepEqual(variants("Phase"), ["Choose", "Revealing", "Offer", "Settled"]);
assert.deepEqual(variants("Payout"), ["Usdc", "Prize"]);
assert.equal(idl.address, deal.PROGRAM_ID.toBase58());

console.log(`client matches idl/deal.json (${Object.keys(built).length} instructions, 2 accounts)`);
