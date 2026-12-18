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
  if (typeof t === "string") return { u8: 1, bool: 1, u32: 4, u64: 8, pubkey: 32 }[t] ?? NaN;
  if ("array" in t) return size(t.array[0]) * t.array[1];
  return NaN;
};

const k = () => Keypair.generate().publicKey;
const built: Record<string, TransactionInstruction> = {
  init_vault: deal.initVault(k(), k(), k(), Array.from({ length: 8 }, k)),
  open_seat: deal.openSeat(k(), k()),
  delegate_seat: deal.delegateSeat(k()),
  buy_round: deal.buyRound(k(), k()),
  start_round: deal.startRound(k(), k(), 3),
  open_box: deal.openBox(k(), k(), 1),
  answer: deal.answer(k(), k(), true),
  settle: deal.settle(k(), k(), k()),
  claim: deal.claim(k(), k()),
};
// Called by the VRF program or the delegation program, never by this client.
const notClientCalled = new Set(["shuffle", "reveal", "pay_out", "process_undelegation"]);

for (const ixDef of idl.instructions as IdlIx[]) {
  if (notClientCalled.has(ixDef.name)) continue;
  const ix = built[ixDef.name];
  assert.ok(ix, `client has no builder for ${ixDef.name}`);
  assert.deepEqual([...ix.data.subarray(0, 8)], ixDef.discriminator, `${ixDef.name} discriminator`);
  const argBytes = ixDef.args.reduce((n, a) => n + size(a.type), 0);
  assert.equal(ix.data.length - 8, argBytes, `${ixDef.name} arg length`);
  assert.equal(ix.keys.length, ixDef.accounts.length, `${ixDef.name} account count`);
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

// The decoders read fixed offsets; pin the field order they assume.
const fields = (name: string) =>
  idl.types.find((t: { name: string }) => t.name === `deal::${name}`).type.fields.map((f: { name: string }) => f.name);
assert.deepEqual(fields("Seat"), ["player", "operator", "round", "player_box", "boxes", "board", "phase", "bump"]);
assert.deepEqual(fields("Ledger"), ["rounds_bought", "rounds_paid", "won_cents", "bump"]);
assert.deepEqual(fields("RoundPaid"), ["player", "round", "player_box", "boxes", "board", "payout"]);
assert.deepEqual(fields("Vault"), ["admin", "validator", "usdc_mint", "asset_mints", "bump"]);
const variants = (name: string) =>
  idl.types.find((t: { name: string }) => t.name === `deal::${name}`).type.variants.map((v: { name: string }) => v.name);
assert.deepEqual(variants("Phase"), ["Idle", "Shuffling", "Choose", "Revealing", "Offer", "Won", "Settled"]);
assert.deepEqual(variants("Payout"), ["Usdc", "Prize"]);

// One known event, encoded by hand, through the log parser.
const event = Buffer.concat([
  Buffer.from((idl.events as { name: string; discriminator: number[] }[]).find((e) => e.name.endsWith("RoundPaid"))!.discriminator),
  k().toBuffer(),
  Buffer.from([7, 0, 0, 0, 2, 5, 255, 6, 1, 2, 3, 4, 255, 7, 6, 5, 4, 3, 2, 1, 0, 1, 6]),
]);
assert.deepEqual(deal.parseRoundPaid(["Program log: x", `Program data: ${event.toString("base64")}`], "sig"), {
  round: 7,
  playerBox: 2,
  boxes: [5, 255, 6, 1, 2, 3, 4, 255],
  board: [7, 6, 5, 4, 3, 2, 1, 0],
  payout: { kind: "Prize", slot: 6 },
  signature: "sig",
});
assert.equal(idl.address, deal.PROGRAM_ID.toBase58());

console.log(`client matches idl/deal.json (${Object.keys(built).length} instructions, 3 accounts, 1 event)`);
