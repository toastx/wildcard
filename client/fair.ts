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

export interface Check {
  boxIdx?: number;
  ok: boolean;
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

/** The 32 random bytes the game received, or undefined if the proof is not the oracle's. */
export function verifiedRandomness(oracleKey: Uint8Array, proof: Uint8Array): Uint8Array | undefined {
  const [input, output, toG, toH, s] = [0, 32, 64, 96, 128].map((at) => proof.subarray(at, at + 32));
  const challenge = hash("VRF-Ephem-Challenge", output, toG, toH, oracleKey, input);
  const c = scalar(hash("VRF-Ephem-HashToScalar", challenge));
  try {
    const signedByOracle = Point.BASE.multiply(scalar(s)).equals(point(toG).add(point(oracleKey).multiply(c)));
    const sameKeyMadeOutput = hashToPoint(input).multiply(scalar(s)).equals(point(toH).add(point(output).multiply(c)));
    return signedByOracle && sameKeyMadeOutput ? hash(output) : undefined;
  } catch {
    return undefined;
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

/** The prize slot a box gets, given the slots already revealed: `Seat::reveal`. */
export function slotFrom(randomness: Uint8Array, revealed: number[]): number {
  const left = [...Array(BOXES).keys()].filter((s) => !revealed.includes(s));
  return left[Number(Buffer.from(randomness).readBigUInt64LE(0) % BigInt(left.length))];
}

/** Replays a paid round from its draws, in the order they were made. */
export function checkRound(round: Pick<PaidRound, "boxes" | "board">, draws: Draw[], oracleKey: Uint8Array): Check[] {
  const boardDraw = draws.find((d) => d.boxIdx === undefined);
  const boxDraws = draws.filter((d) => d.boxIdx !== undefined).sort((a, b) => a.opened - b.opened);
  const openBoxes = round.boxes.flatMap((slot, i) => (slot === HIDDEN ? [] : [i]));
  const drawn = boxDraws.map((d) => d.boxIdx!).sort((a, b) => a - b);
  if (!boardDraw || drawn.join() !== openBoxes.join()) {
    throw new Error("Some of this round's draws are missing from the rollup's history, so it cannot be checked.");
  }
  const revealed: number[] = [];
  return [boardDraw, ...boxDraws].map(({ boxIdx, proof, signature }) => {
    const randomness = verifiedRandomness(oracleKey, proof);
    if (boxIdx === undefined) {
      return { signature, ok: !!randomness && boardFrom(randomness).join() === round.board.join() };
    }
    const ok = !!randomness && slotFrom(randomness, revealed) === round.boxes[boxIdx];
    revealed.push(round.boxes[boxIdx]);
    return { boxIdx, signature, ok };
  });
}

// ---------------------------------------------------------------------------
// Reading the evidence

/** The oracle's public VRF key, from the VRF program's account on Solana. */
export async function fetchOracleKey(base: Connection): Promise<Uint8Array> {
  const [address] = PublicKey.findProgramAddressSync([Buffer.from("oracle"), ORACLE.toBuffer()], VRF_PROGRAM_ID);
  const info = await base.getAccountInfo(address);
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
