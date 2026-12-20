// Plays whole rounds through app/src/scene.ts against a pretend chain.
import assert from "node:assert/strict";
import * as deal from "../client/deal.ts";
import { calls, dealt, finalTwo, next, rest, start, type Beat, type Scene } from "../app/src/scene.ts";

const H = deal.HIDDEN;
const seat = (boxes: number[], phase: deal.Phase, playerBox = 2) =>
  ({ round: 2, playerBox, boxes, board: [0, 1, 2, 3, 4, 5, 6, 7], phase }) as deal.Seat;
/** Runs until the scene waits: every beat it passes, with when it starts. */
function run(scene: Scene, live: deal.Seat, asked?: number) {
  const log: [Beat, number][] = [];
  let at = 0;
  for (let step; (step = next(scene, live, asked)); ) {
    at += step[0];
    scene = step[1];
    log.push([scene.beat, at]);
    assert(log.length < 20, "never loops");
  }
  return { scene, log };
}

const before = seat([6, 1, H, H, 3, H, H, 5], { kind: "Choose" });
const waiting = run(rest(before), before, 3);
assert.deepEqual(waiting.log, [["opening", 0]], "a tap waits for the draw");
assert.equal(run(waiting.scene, before).scene.beat, "board", "a failed tap goes back");

// From the tap: face at 0.4s, ringing at 1.3s, chat at 2.8s.
const offer = seat([6, 1, H, 4, 3, H, H, 5], { kind: "Offer" });
const call = run(waiting.scene, offer);
assert.deepEqual(call.log, [["turn", 0], ["land", 400], ["ring", 1300], ["call", 2800]]);
assert.deepEqual([call.scene.box, calls(call.scene), calls(rest(before))], [3, 2, 1]);
assert.equal(calls({ ...call.scene, beat: "land" }), 1, "the bolt drains on the ring, not before");

assert.equal(run(call.scene, { ...offer, phase: { kind: "Choose" } }).scene.beat, "board");
const usdc: deal.Payout = { kind: "Usdc", amount: 1n };
assert.equal(run(call.scene, { ...offer, phase: { kind: "Won", payout: usdc } }).scene.beat, "sold");

// Keep or swap, then the result. A swap makes the other box the player's.
const two = seat([6, 1, H, 4, 3, H, 7, 5], { kind: "Choose" });
const beats = (box: number, slot: number) => {
  const boxes = two.boxes.map((s, i) => (i === box ? slot : s));
  return run(rest(two), seat(boxes, { kind: "Settled", payout: { kind: "Prize", slot } }, box), box);
};
const swapped = beats(5, 0);
assert.deepEqual(swapped.log, [["moving", 0], ["shaking", 1100], ["reveal", 1800], ["won", 2600], ["left", 3800]]);
assert.deepEqual([swapped.scene.mine, swapped.scene.box], [2, 5]);
assert.deepEqual(beats(2, 2).log[1], ["shaking", 500]);
assert.equal(run(rest(two), two, 5).scene.beat, "shaking", "shakes until the draw lands");

// A new round slams its assets in once, then waits. A round under way skips that.
const fresh = seat(Array(8).fill(H), { kind: "Choose" });
assert.deepEqual([start(fresh).beat, run(start(fresh), fresh).log], ["stock", [["board", 2000]]]);
assert.deepEqual([start(before).beat, start(offer).beat], ["board", "call"]);
assert.deepEqual([dealt(fresh), dealt({ ...fresh, board: Array(8).fill(H) })], [true, false]);

console.log("scene: ok");

// The sixth box opened stays the scene's box, and must not count as one of the final two.
const lastOpened = { ...rest(two), box: 0 };
assert.deepEqual(finalTwo(lastOpened), { other: 5, pair: [0, 2] }, "the final two are the sealed boxes");
