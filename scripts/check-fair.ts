// Checks client/fair.ts on real VRF proofs: a round played on devnet, whose
// result Solana recorded. Offline; the fixture holds the public data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fair from "../client/fair.ts";

const fixture = JSON.parse(readFileSync(new URL("./fair-round.json", import.meta.url), "utf8"));
const oracleKey = Buffer.from(fixture.oracleKey, "hex");
const boxDraws: fair.Draw[] = fixture.draws.map((d: { boxIdx: number; opened: number; proof: string }) => ({
  ...d,
  round: fixture.round,
  proof: Buffer.from(d.proof, "hex"),
  signature: `box ${d.boxIdx}`,
}));

// The same draw as `the_board_is_drawn_once_per_round` in round/tests.rs.
assert.deepEqual(fair.boardFrom(Uint8Array.from({ length: 32 }, (_, i) => i)), [6, 3, 5, 7, 4, 2, 1, 0]);

// The round predates drawn boards, so another real draw stands in for its board.
const proof = Buffer.from(fixture.boardProof, "hex");
const draws = [{ round: fixture.round, opened: 0, proof, signature: "board" }, ...boxDraws];
const round = { boxes: fixture.boxes as number[], board: fair.boardFrom(fair.randomnessOf(proof)) };
const failed = (r: typeof round, d: fair.Draw[], key = oracleKey) =>
  fair.checkRound(r, d, key).filter((c) => !c.ok).map((c) => c.signature);

assert.deepEqual(failed(round, [...draws].reverse()), [], "a real round passes, in any order");

// Change any part of any proof and that draw fails.
draws.forEach((d, at) => {
  for (let part = 0; part < 5; part++) {
    const forged = Buffer.from(d.proof);
    forged[32 * part + 7] ^= 1;
    assert.deepEqual(failed(round, draws.map((x, i) => (i === at ? { ...x, proof: forged } : x))), [d.signature], `part ${part} of ${d.signature}`);
  }
});
assert.equal(failed(round, draws, Buffer.from(fixture.boardProof, "hex").subarray(32, 64)).length, draws.length, "another key");

// The app lets a player fake any prize they like: the number works, the proof does not.
for (const { boxIdx, left, proof } of fair.checkRound(round, draws, oracleKey).slice(1)) {
  assert.equal(left.length, 8 - boxDraws.findIndex((d) => d.boxIdx === boxIdx));
  for (const slot of left) {
    const fake = fair.forge(proof, (r) => fair.slotFrom(fair.numberFrom(r), left) === slot);
    assert.equal(fair.slotFrom(fair.numberFrom(fair.randomnessOf(fake)), left), slot);
    assert.ok(!fair.isGenuine(oracleKey, fake), `box ${boxIdx} faked to slot ${slot}`);
  }
}

// A recorded result that the draws do not give is caught.
const swapped = [...round.boxes];
[swapped[boxDraws[0].boxIdx!], swapped[boxDraws[1].boxIdx!]] = [swapped[boxDraws[1].boxIdx!], swapped[boxDraws[0].boxIdx!]];
assert.ok(failed({ ...round, boxes: swapped }, draws).length > 0, "swapped boxes");
assert.deepEqual(failed({ ...round, board: [...round.board].reverse() }, draws), ["board"], "another board");

// A draw that is gone or extra is an error, not a pass.
assert.throws(() => fair.checkRound(round, draws.slice(1), oracleKey), /missing/);
assert.throws(() => fair.checkRound(round, draws.slice(0, -1), oracleKey), /missing/);

console.log(`fairness check passes devnet round ${fixture.round} (${draws.length} real proofs) and rejects every forgery`);
