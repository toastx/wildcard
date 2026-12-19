// Checks a finished round against its VRF draws, trusting neither this app nor
// our program. Each draw carries a proof that only the oracle's key could have
// made, for one input and one output. The rest replays the game's two rules
// (how a draw orders the board, how it fills a box) on those outputs and
// compares them with the round recorded on Solana.

import { PublicKey, type Connection } from "@solana/web3.js";
import { ristretto255 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import bs58 from "bs58";
import { BOXES, HIDDEN, PROGRAM_ID, VRF_PROGRAM_ID, discriminator, seatPda, type PaidRound } from "./deal.ts";

/** The oracle behind `DEFAULT_EPHEMERAL_QUEUE`, whose address derives from this key. */
export const ORACLE = new PublicKey("vrfkfM4uoisXZQPrFiS2brY4oMkU9EWjyvmvqaFd5AS");

/** One VRF answer. `boxIdx` is undefined for the draw that set the board. */
export interface Draw {
  round: number;
  boxIdx?: number;
  /** Other boxes already open when it was drawn. */
  opened: number;
  /** input, output, commitment to G, commitment to h, s: 32 bytes each. */
  proof: Uint8Array;
  signature: string;
}

/** One draw of a round, with what a person needs to redo it by hand. */
export interface Check {
  boxIdx?: number;
  /** The oracle made this answer, for this request. */
  genuine: boolean;
  /** Genuine, and it gives the result Solana recorded. */
  ok: boolean;
  /** For a box: `left[number % left.length]` is the prize slot drawn. */
  number: bigint;
  /** Prize slots still in play before this draw. */
  left: number[];
  proof: Uint8Array;
  signature: string;
}

// ---------------------------------------------------------------------------
// The proof, as `verify_vrf` in magicblock-labs/ephemeral-vrf checks it

const { Point } = ristretto255;
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const hash = (...parts: (string | Uint8Array)[]) => sha256(Buffer.concat(parts.map((p) => Buffer.from(p as Uint8Array))));
const scalar = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).reverse().toString("hex")}`) % ORDER;
const point = (b: Uint8Array) => Point.fromHex(Buffer.from(b).toString("hex"));

function hashToPoint(input: Uint8Array) {
  for (let i = 0; i < 512; i++) {
    try {
      return point(hash("VRF-Ephem-v2-HashToRistretto", Uint8Array.of(i & 255, i >> 8), input));
    } catch {
      // Not a point: try the next counter, as the oracle does.
    }
  }
  throw new Error("no point for this input");
}

/** The 32 random bytes the game receives for an answer, genuine or not. */
export const randomnessOf = (proof: Uint8Array) => hash(proof.subarray(32, 64));

/** Whether only the oracle's secret key could have made this answer to this request. */
export function isGenuine(oracleKey: Uint8Array, proof: Uint8Array): boolean {
  const [input, output, toG, toH, s] = [0, 32, 64, 96, 128].map((at) => proof.subarray(at, at + 32));
  const challenge = hash("VRF-Ephem-Challenge", output, toG, toH, oracleKey, input);
  const c = scalar(hash("VRF-Ephem-HashToScalar", challenge));
  try {
    const signedByOracle = Point.BASE.multiply(scalar(s)).equals(point(toG).add(point(oracleKey).multiply(c)));
    const sameKeyMadeOutput = hashToPoint(input).multiply(scalar(s)).equals(point(toH).add(point(output).multiply(c)));
    return signedByOracle && sameKeyMadeOutput;
  } catch {
    return false;
  }
}

/** The proof with its answer replaced by one whose random bytes `wanted` accepts. */
export function forge(proof: Uint8Array, wanted: (randomness: Uint8Array) => boolean): Uint8Array {
  for (let i = 0; ; i++) {
    const fake = Uint8Array.from(proof);
    fake.set(hashToPoint(Uint8Array.of(i & 255, i >> 8)).toRawBytes(), 32);
    if (wanted(randomnessOf(fake))) return fake;
  }
}

// ---------------------------------------------------------------------------
// The game's two rules, mirroring round/rules.rs

/** The asset on each prize slot: `Seat::shuffle`. */
export function boardFrom(randomness: Uint8Array): number[] {
  const bytes = Buffer.from(randomness);
  const board = [...Array(BOXES).keys()];
  for (let i = BOXES - 1, at = 0; i > 0; i--, at += 4) {
    const j = bytes.readUInt32LE(at) % (i + 1);
    [board[i], board[j]] = [board[j], board[i]];
  }
  return board;
}

export const numberFrom = (randomness: Uint8Array) => Buffer.from(randomness).readBigUInt64LE(0);
/** The prize slot a box gets out of those left: `Seat::reveal`. */
export const slotFrom = (number: bigint, left: number[]) => left[Number(number % BigInt(left.length))];

/** Replays a paid round from its draws, in the order they were made. */
export function checkRound(round: Pick<PaidRound, "boxes" | "board">, draws: Draw[], oracleKey: Uint8Array): Check[] {
  const boardDraw = draws.find((d) => d.boxIdx === undefined);
  const boxDraws = draws.filter((d) => d.boxIdx !== undefined).sort((a, b) => a.opened - b.opened);
  const openBoxes = round.boxes.flatMap((slot, i) => (slot === HIDDEN ? [] : [i]));
  const drawn = boxDraws.map((d) => d.boxIdx!).sort((a, b) => a - b);
  if (!boardDraw || drawn.join() !== openBoxes.join()) {
    throw new Error("Some of this round's draws are missing from the rollup's history, so it cannot be checked.");
  }
  let left = [...Array(BOXES).keys()];
  return [boardDraw, ...boxDraws].map(({ boxIdx, proof, signature }) => {
    const randomness = randomnessOf(proof);
    const number = numberFrom(randomness);
    const genuine = isGenuine(oracleKey, proof);
    const check = { boxIdx, genuine, number, left, proof, signature };
    if (boxIdx === undefined) return { ...check, ok: genuine && boardFrom(randomness).join() === round.board.join() };
    const slot = round.boxes[boxIdx];
    const ok = genuine && slotFrom(number, left) === slot;
    left = left.filter((s) => s !== slot);
    return { ...check, ok };
  });
}

// ---------------------------------------------------------------------------
// Reading the evidence

/** The VRF program's account that publishes the oracle's key. */
export const oracleKeyAccount = () =>
  PublicKey.findProgramAddressSync([Buffer.from("oracle"), ORACLE.toBuffer()], VRF_PROGRAM_ID)[0];

/** The oracle's public VRF key, as published on Solana. */
export async function fetchOracleKey(base: Connection): Promise<Uint8Array> {
  const info = await base.getAccountInfo(oracleKeyAccount());
  if (!info?.owner.equals(VRF_PROGRAM_ID)) throw new Error("the VRF oracle's account was not found");
  return info.data.subarray(8, 40);
}

const PROVIDE_RANDOMNESS_BYTES = 8 + 5 * 32;
const SHUFFLE = discriminator("global", "shuffle");
const REVEAL = discriminator("global", "reveal");

async function fetchDraw(er: Connection, signature: string): Promise<Draw | undefined> {
  const tx = await er.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  if (!tx) return undefined;
  const keys = tx.transaction.message.getAccountKeys().staticAccountKeys;
  const { compiledInstructions } = tx.transaction.message;
  const at = compiledInstructions.findIndex(
    (ix) => keys[ix.programIdIndex].equals(VRF_PROGRAM_ID) && ix.data.length === PROVIDE_RANDOMNESS_BYTES,
  );
  const callback = tx.meta?.innerInstructions
    ?.find((inner) => inner.index === at)
    ?.instructions.find((ix) => keys[ix.programIdIndex].equals(PROGRAM_ID));
  if (!callback) return undefined;
  // Discriminator, 32 random bytes, then the callback's own arguments.
  const data = Buffer.from(bs58.decode(callback.data));
  const name = data.subarray(0, 8);
  const proof = compiledInstructions[at].data.subarray(8);
  if (name.equals(SHUFFLE)) return { round: data.readUInt32LE(40), opened: 0, proof, signature };
  if (name.equals(REVEAL)) return { round: data.readUInt32LE(42), boxIdx: data[40], opened: data[41], proof, signature };
  return undefined;
}

/** Every draw of one round, walking the seat's rollup history back to it. */
export async function fetchDraws(er: Connection, player: PublicKey, round: number): Promise<Draw[]> {
  const history = await er.getSignaturesForAddress(seatPda(player), { limit: 1000 });
  const landed = history.filter((s) => !s.err);
  const draws: Draw[] = [];
  for (let i = 0; i < landed.length; i += 10) {
    const page = await Promise.all(landed.slice(i, i + 10).map((s) => fetchDraw(er, s.signature)));
    const found = page.filter((d) => d !== undefined);
    draws.push(...found.filter((d) => d.round === round));
    if (found.some((d) => d.round < round)) break;
  }
  return draws;
}
