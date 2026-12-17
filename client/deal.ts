// Shared client for the deal program: PDAs, instruction builders, account
// decoders, and the derived numbers the UI shows. No IDL at runtime:
// instructions are an Anchor discriminator, sha256("global:<name>")[..8],
// followed by borsh-encoded args. scripts/check-client.ts checks every
// builder against idl/deal.json, which the program itself prints.

import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_SLOT_HASHES_PUBKEY,
  Transaction,
  TransactionInstruction,
  type AccountMeta,
} from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha256";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ConnectionMagicRouter,
  DELEGATION_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  MAGIC_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount,
  delegationRecordPdaFromDelegatedAccount,
} from "@magicblock-labs/ephemeral-rollups-sdk";

export const PROGRAM_ID = new PublicKey("4Heg3s7AmUKonSac1pSm9KTWxZeJcWWZFRcxznYp9f6s");
export const VRF_PROGRAM_ID = new PublicKey("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
export const DEFAULT_EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
/** devnet-as, used when the router cannot name a closest validator. */
export const FALLBACK_VALIDATOR = new PublicKey("MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");

export const BASE_RPC = "https://rpc.magicblock.app/devnet";
export const ROUTER_RPC = "https://devnet-router.magicblock.app/";

export const PRIZE_CENTS = [1500, 900, 550, 400, 250, 100, 75, 25] as const;
export const PRIZE_NAMES = ["NVDAx", "AAPLx", "TSLAx", "MSFTx", "GOOGLx", "AMZNx", "METAx", "SPYx"] as const;
export const ENTRY_CENTS = 500;
export const USDC_PER_CENT = 10_000n;
export const USDC_DECIMALS = 6;
export const HIDDEN = 255;
export const BOXES = 8;
export const FINAL_OPENED = 6;

// ---------------------------------------------------------------------------
// PDAs

const pda = (seeds: (Buffer | Uint8Array)[], program = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];

export const vaultPda = () => pda([Buffer.from("vault")]);
export const gamePda = (player: PublicKey) => pda([Buffer.from("game"), player.toBuffer()]);
export const identityPda = () => pda([Buffer.from("identity")]);

// The operator key signs every ER transaction. It is derived from the wallet's
// signature over this message, so any browser rebuilds it with one popup.
export const operatorMessage = (player: PublicKey) =>
  new TextEncoder().encode(
    [
      "Deal or No Deal",
      "Sign to create the session key for your game. This moves no funds.",
      `program: ${PROGRAM_ID.toBase58()}`,
      `game: ${gamePda(player).toBase58()}`,
      `player: ${player.toBase58()}`,
    ].join("\n"),
  );

// Ed25519 signatures are deterministic, so the same wallet gets the same key.
export const operatorFromSignature = (signature: Uint8Array) => Keypair.fromSeed(sha256(signature));
export const ata = (owner: PublicKey, mint: PublicKey) =>
  pda([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM_ID);

// ---------------------------------------------------------------------------
// Encoding

export const discriminator = (namespace: "global" | "account", name: string) =>
  Buffer.from(sha256(`${namespace}:${name}`)).subarray(0, 8);

const u8 = (n: number) => Buffer.from([n]);
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};

const w = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const sw = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: true });
const sr = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: false });

const ix = (name: string, keys: AccountMeta[], ...args: Buffer[]) =>
  new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data: Buffer.concat([discriminator("global", name), ...args]),
  });

// ---------------------------------------------------------------------------
// Instructions, in the account order of the program's Accounts structs

export const initVault = (admin: PublicKey, usdcMint: PublicKey, prizeMints: PublicKey[], prizeAmounts: bigint[]) =>
  ix(
    "init_vault",
    [sw(admin), w(vaultPda()), r(usdcMint), r(SystemProgram.programId)],
    ...prizeMints.map((m) => m.toBuffer()),
    ...prizeAmounts.map(u64),
  );

export const startGame = (player: PublicKey, usdcMint: PublicKey, operator: PublicKey, playerBox: number) =>
  ix(
    "start_game",
    [
      sw(player),
      w(gamePda(player)),
      r(vaultPda()),
      w(ata(player, usdcMint)),
      w(ata(vaultPda(), usdcMint)),
      r(TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    operator.toBuffer(),
    u8(playerBox),
  );

export const delegateGame = (player: PublicKey, validator: PublicKey) => {
  const game = gamePda(player);
  return ix("delegate_game", [
    sw(player),
    w(delegateBufferPdaFromDelegatedAccountAndOwnerProgram(game, PROGRAM_ID)),
    w(delegationRecordPdaFromDelegatedAccount(game)),
    w(delegationMetadataPdaFromDelegatedAccount(game)),
    w(game),
    r(PROGRAM_ID),
    r(DELEGATION_PROGRAM_ID),
    r(SystemProgram.programId),
    r(validator), // remaining account: the ER validator to delegate to
  ]);
};

export const openBox = (operator: PublicKey, player: PublicKey, boxIdx: number) =>
  ix(
    "open_box",
    [
      sw(operator),
      w(gamePda(player)),
      w(DEFAULT_EPHEMERAL_QUEUE),
      r(identityPda()),
      r(VRF_PROGRAM_ID),
      r(SYSVAR_SLOT_HASHES_PUBKEY),
      r(SystemProgram.programId),
    ],
    u8(boxIdx),
  );

export const answer = (operator: PublicKey, player: PublicKey, deal: boolean) =>
  ix("answer", [sr(operator), w(gamePda(player))], u8(deal ? 1 : 0));

export const finish = (operator: PublicKey, player: PublicKey) =>
  ix("finish", [sw(operator), w(gamePda(player)), r(MAGIC_PROGRAM_ID), w(MAGIC_CONTEXT_ID)]);

export const claim = (player: PublicKey, mint: PublicKey) =>
  ix("claim", [
    sw(player),
    w(gamePda(player)),
    r(vaultPda()),
    r(mint),
    w(ata(vaultPda(), mint)),
    w(ata(player, mint)),
    r(TOKEN_PROGRAM_ID),
    r(ASSOCIATED_TOKEN_PROGRAM_ID),
    r(SystemProgram.programId),
  ]);

// ---------------------------------------------------------------------------
// Accounts

export type Payout = { kind: "Usdc"; amount: bigint } | { kind: "Prize"; slot: number };
export type Phase =
  | { kind: "Choose" }
  | { kind: "Revealing"; boxIdx: number }
  | { kind: "Offer" }
  | { kind: "Settled"; payout: Payout };

export interface Game {
  player: PublicKey;
  operator: PublicKey;
  playerBox: number;
  boxes: number[];
  phase: Phase;
}

export interface Vault {
  admin: PublicKey;
  usdcMint: PublicKey;
  prizeMints: PublicKey[];
  prizeAmounts: bigint[];
}

function expectAccount(data: Buffer, name: string) {
  if (!data.subarray(0, 8).equals(discriminator("account", name))) {
    throw new Error(`not a ${name} account`);
  }
}

export function decodeGame(data: Buffer): Game {
  expectAccount(data, "Game");
  const key = (at: number) => new PublicKey(data.subarray(at, at + 32));
  const boxes = [...data.subarray(73, 81)];
  const tag = data[81];
  let phase: Phase;
  if (tag === 0) phase = { kind: "Choose" };
  else if (tag === 1) phase = { kind: "Revealing", boxIdx: data[82] };
  else if (tag === 2) phase = { kind: "Offer" };
  else if (tag === 3) {
    const payout: Payout =
      data[82] === 0 ? { kind: "Usdc", amount: data.readBigUInt64LE(83) } : { kind: "Prize", slot: data[83] };
    phase = { kind: "Settled", payout };
  } else throw new Error(`bad phase tag ${tag}`);
  return { player: key(8), operator: key(40), playerBox: data[72], boxes, phase };
}

export function decodeVault(data: Buffer): Vault {
  expectAccount(data, "Vault");
  const key = (at: number) => new PublicKey(data.subarray(at, at + 32));
  return {
    admin: key(8),
    usdcMint: key(40),
    prizeMints: Array.from({ length: 8 }, (_, i) => key(72 + 32 * i)),
    prizeAmounts: Array.from({ length: 8 }, (_, i) => data.readBigUInt64LE(328 + 8 * i)),
  };
}

// ---------------------------------------------------------------------------
// Derived numbers, mirroring the program (display only)

export const opened = (g: Game) => g.boxes.filter((s, i) => i !== g.playerBox && s !== HIDDEN).length;
export const remaining = (g: Game) => [...Array(BOXES).keys()].filter((s) => !g.boxes.includes(s));
export const offerPct = (openedCount: number) => ({ 3: 80, 5: 90, 6: 95 })[openedCount];

export function offerCents(g: Game): number | undefined {
  const pct = offerPct(opened(g));
  if (pct === undefined) return undefined;
  const rest = remaining(g);
  const sum = rest.reduce((a, s) => a + PRIZE_CENTS[s], 0);
  return Math.floor((pct * sum) / (100 * rest.length));
}

/** Which box the next open must target, or undefined when the player picks. */
export const forcedBox = (g: Game) => (opened(g) === FINAL_OPENED ? g.playerBox : undefined);

/** Payout mint for a settled game. */
export const payoutMint = (payout: Payout, vault: Vault) =>
  payout.kind === "Usdc" ? vault.usdcMint : vault.prizeMints[payout.slot];

// ---------------------------------------------------------------------------
// Routing and sending

export const router = () => new ConnectionMagicRouter(ROUTER_RPC, { wsEndpoint: ROUTER_RPC.replace(/^http/, "ws") });

export async function closestValidator(r: ConnectionMagicRouter): Promise<PublicKey> {
  try {
    return new PublicKey((await r.getClosestValidator()).identity);
  } catch {
    return FALLBACK_VALIDATOR;
  }
}

/** The ER endpoint that holds `account`, or undefined while it is not delegated. */
export async function erEndpoint(r: ConnectionMagicRouter, account: PublicKey): Promise<string | undefined> {
  const status = (await r.getDelegationStatus(account)) as { isDelegated: boolean; fqdn?: string };
  return status.isDelegated ? status.fqdn : undefined;
}

export const erConnection = (fqdn: string) =>
  new Connection(fqdn, { commitment: "confirmed", wsEndpoint: fqdn.replace(/^http/, "ws") });

export async function waitFor<T>(what: string, poll: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    const value = await poll();
    if (value !== undefined) return value;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Signs with `payer` (plus `signers`) and sends with preflight on. On the ER
 * the payer may hold zero lamports: ER transactions are fee-free.
 */
export async function send(
  conn: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  signers: Keypair[] = [],
): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  const tx = new Transaction({ feePayer: payer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(payer, ...signers);
  const signature = await conn.sendRawTransaction(tx.serialize());
  const { value } = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (value.err) throw new Error(`${signature} failed: ${JSON.stringify(value.err)}`);
  return signature;
}

export async function fetchGame(conn: Connection, player: PublicKey): Promise<Game | undefined> {
  const info = await conn.getAccountInfo(gamePda(player));
  return info && info.owner.equals(PROGRAM_ID) ? decodeGame(info.data) : undefined;
}

export async function fetchVault(conn: Connection): Promise<Vault> {
  const info = await conn.getAccountInfo(vaultPda());
  if (!info) throw new Error("vault not initialized; run npm run setup");
  return decodeVault(info.data);
}
