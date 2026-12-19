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
  escrowPdaFromEscrowAuthority,
  magicFeeVaultPdaFromValidator,
} from "@magicblock-labs/ephemeral-rollups-sdk";

export const PROGRAM_ID = new PublicKey("J8ogff1pa8pyjxLcX8fTS6ZhQWxbD8faHJkonQeLNzv8");
export const VRF_PROGRAM_ID = new PublicKey("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
export const DEFAULT_EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
/** devnet-as, used when the router cannot name a closest validator. */
export const FALLBACK_VALIDATOR = new PublicKey("MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");

export const BASE_RPC = "https://rpc.magicblock.app/devnet";
export const ROUTER_RPC = "https://devnet-router.magicblock.app/";

export const PRIZE_CENTS = [1500, 900, 550, 400, 250, 100, 75, 25] as const;
/** In the order of the Vault's `asset_mints`. Each round draws which value each one carries. */
export const ASSETS = ["NVDAx", "AAPLx", "TSLAx", "BTC", "ETH", "SOL", "XAU", "USDC"] as const;
export const ENTRY_CENTS = 500;
/** Every mint has 6 decimals, and a mock asset is worth $1 a token. */
export const UNITS_PER_CENT = 10_000n;
export const DECIMALS = 6;
export const HIDDEN = 255;
export const BOXES = 8;
export const FINAL_OPENED = 6;
/** Ask for a draw again once its answer is this late. */
export const VRF_RETRY_MS = 20_000;
/** The seat undelegates after this many rounds; the next buy delegates it again. */
export const ROUNDS_PER_DELEGATION = 25;

// ---------------------------------------------------------------------------
// PDAs

const pda = (seeds: (Buffer | Uint8Array)[], program = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];

export const vaultPda = () => pda([Buffer.from("vault")]);
export const seatPda = (player: PublicKey) => pda([Buffer.from("seat"), player.toBuffer()]);
export const ledgerPda = (player: PublicKey) => pda([Buffer.from("ledger"), player.toBuffer()]);
/** Holds the SOL that opens the player's prize token accounts. */
export const escrowPda = (player: PublicKey) => escrowPdaFromEscrowAuthority(seatPda(player));
export const identityPda = () => pda([Buffer.from("identity")]);

// The operator key signs every ER transaction. It is derived from the wallet's
// signature over this message, so any browser rebuilds it with one popup.
export const operatorMessage = (player: PublicKey) =>
  new TextEncoder().encode(
    [
      "Deal or No Deal",
      "Sign to create the key that plays your rounds. This moves no funds.",
      `program: ${PROGRAM_ID.toBase58()}`,
      `seat: ${seatPda(player).toBase58()}`,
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

export const initVault = (admin: PublicKey, validator: PublicKey, usdcMint: PublicKey, assetMints: PublicKey[]) =>
  ix(
    "init_vault",
    [sw(admin), w(vaultPda()), r(usdcMint), r(SystemProgram.programId)],
    validator.toBuffer(),
    ...assetMints.map((m) => m.toBuffer()),
  );

export const openSeat = (player: PublicKey, operator: PublicKey) =>
  ix("open_seat", [sw(player), w(seatPda(player)), r(SystemProgram.programId)], operator.toBuffer());

export const delegateSeat = (player: PublicKey) => {
  const seat = seatPda(player);
  return ix("delegate_seat", [
    sw(player),
    r(vaultPda()),
    w(delegateBufferPdaFromDelegatedAccountAndOwnerProgram(seat, PROGRAM_ID)),
    w(delegationRecordPdaFromDelegatedAccount(seat)),
    w(delegationMetadataPdaFromDelegatedAccount(seat)),
    w(seat),
    r(PROGRAM_ID),
    r(DELEGATION_PROGRAM_ID),
    r(SystemProgram.programId),
  ]);
};

export const buyRound = (player: PublicKey, usdcMint: PublicKey) =>
  ix("buy_round", [
    sw(player),
    w(ledgerPda(player)),
    r(vaultPda()),
    w(ata(player, usdcMint)),
    w(ata(vaultPda(), usdcMint)),
    r(TOKEN_PROGRAM_ID),
    r(SystemProgram.programId),
  ]);

/** What every instruction that requests a draw ends with. */
const vrfAccounts = () => [
  w(DEFAULT_EPHEMERAL_QUEUE),
  r(identityPda()),
  r(VRF_PROGRAM_ID),
  r(SYSVAR_SLOT_HASHES_PUBKEY),
  r(SystemProgram.programId),
];

export const startRound = (operator: PublicKey, player: PublicKey, playerBox: number) =>
  ix("start_round", [sw(operator), w(seatPda(player)), r(ledgerPda(player)), ...vrfAccounts()], u8(playerBox));

export const openBox = (operator: PublicKey, player: PublicKey, boxIdx: number) =>
  ix("open_box", [sw(operator), w(seatPda(player)), ...vrfAccounts()], u8(boxIdx));

export const answer = (operator: PublicKey, player: PublicKey, deal: boolean) =>
  ix("answer", [sr(operator), w(seatPda(player))], u8(deal ? 1 : 0));

export const settle = (operator: PublicKey, player: PublicKey, validator: PublicKey) =>
  ix("settle", [
    sr(operator),
    w(seatPda(player)),
    r(vaultPda()),
    w(magicFeeVaultPdaFromValidator(validator)),
    r(PROGRAM_ID),
    r(MAGIC_PROGRAM_ID),
    w(MAGIC_CONTEXT_ID),
  ]);

/** Fallback for a payout that did not arrive with its commit. */
export const claim = (player: PublicKey, mint: PublicKey) =>
  ix("claim", [
    sw(player),
    r(seatPda(player)),
    w(ledgerPda(player)),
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
  | { kind: "Idle" }
  /** Waiting for the draw that puts an asset on each prize slot. */
  | { kind: "Shuffling" }
  | { kind: "Choose" }
  | { kind: "Revealing"; boxIdx: number }
  | { kind: "Offer" }
  /** Over, not yet committed. */
  | { kind: "Won"; payout: Payout }
  /** Commit scheduled; paid once it lands on base. */
  | { kind: "Settled"; payout: Payout };

export interface Seat {
  player: PublicKey;
  operator: PublicKey;
  round: number;
  playerBox: number;
  boxes: number[];
  /** Asset (index into `ASSETS`) carried by each prize slot, or `HIDDEN` until drawn. */
  board: number[];
  phase: Phase;
}

export interface Ledger {
  roundsBought: number;
  roundsPaid: number;
  wonCents: number;
}

export interface Vault {
  admin: PublicKey;
  validator: PublicKey;
  usdcMint: PublicKey;
  assetMints: PublicKey[];
}

function expectAccount(data: Buffer, name: string) {
  if (!data.subarray(0, 8).equals(discriminator("account", name))) {
    throw new Error(`not a ${name} account`);
  }
}

const decodePayout = (data: Buffer, at: number): Payout =>
  data[at] === 0 ? { kind: "Usdc", amount: data.readBigUInt64LE(at + 1) } : { kind: "Prize", slot: data[at + 1] };

export function decodeSeat(data: Buffer): Seat {
  expectAccount(data, "Seat");
  const key = (at: number) => new PublicKey(data.subarray(at, at + 32));
  const tag = data[93];
  let phase: Phase;
  if (tag === 0) phase = { kind: "Idle" };
  else if (tag === 1) phase = { kind: "Shuffling" };
  else if (tag === 2) phase = { kind: "Choose" };
  else if (tag === 3) phase = { kind: "Revealing", boxIdx: data[94] };
  else if (tag === 4) phase = { kind: "Offer" };
  else if (tag === 5) phase = { kind: "Won", payout: decodePayout(data, 94) };
  else if (tag === 6) phase = { kind: "Settled", payout: decodePayout(data, 94) };
  else throw new Error(`bad phase tag ${tag}`);
  return {
    player: key(8),
    operator: key(40),
    round: data.readUInt32LE(72),
    playerBox: data[76],
    boxes: [...data.subarray(77, 85)],
    board: [...data.subarray(85, 93)],
    phase,
  };
}

export function decodeLedger(data: Buffer): Ledger {
  expectAccount(data, "Ledger");
  return {
    roundsBought: data.readUInt32LE(8),
    roundsPaid: data.readUInt32LE(12),
    wonCents: Number(data.readBigUInt64LE(16)),
  };
}

export function decodeVault(data: Buffer): Vault {
  expectAccount(data, "Vault");
  const key = (at: number) => new PublicKey(data.subarray(at, at + 32));
  return {
    admin: key(8),
    validator: key(40),
    usdcMint: key(72),
    assetMints: Array.from({ length: 8 }, (_, i) => key(104 + 32 * i)),
  };
}

// ---------------------------------------------------------------------------
// Derived numbers, mirroring the program (display only)

export const opened = (g: Seat) => g.boxes.filter((s, i) => i !== g.playerBox && s !== HIDDEN).length;
export const remaining = (g: Seat) => [...Array(BOXES).keys()].filter((s) => !g.boxes.includes(s));
export const offerPct = (openedCount: number) => ({ 3: 80, 5: 90, 6: 95 })[openedCount];

export function offerCents(g: Seat): number | undefined {
  const pct = offerPct(opened(g));
  if (pct === undefined) return undefined;
  const rest = remaining(g);
  const sum = rest.reduce((a, s) => a + PRIZE_CENTS[s], 0);
  return Math.floor((pct * sum) / (100 * rest.length));
}

/** The box the player may swap theirs for, once only two are left to choose from. */
export const swapBox = (g: Seat) =>
  g.phase.kind === "Choose" && opened(g) === FINAL_OPENED
    ? g.boxes.findIndex((s, i) => s === HIDDEN && i !== g.playerBox)
    : undefined;

/** Profit over every paid round, in cents. */
export const pnlCents = (l: Ledger) => l.wonCents - ENTRY_CENTS * l.roundsPaid;

export const payoutCents = (p: Payout) =>
  p.kind === "Usdc" ? Number(p.amount / UNITS_PER_CENT) : PRIZE_CENTS[p.slot];

/** Mint a payout is made in. */
export const payoutMint = (payout: Payout, board: number[], vault: Vault) =>
  payout.kind === "Usdc" ? vault.usdcMint : vault.assetMints[board[payout.slot]];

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

/** The seat as `conn` sees it. On base that is the last committed state. */
export async function fetchSeat(conn: Connection, player: PublicKey): Promise<Seat | undefined> {
  const info = await conn.getAccountInfo(seatPda(player));
  return info ? decodeSeat(info.data) : undefined;
}

export async function fetchLedger(conn: Connection, player: PublicKey): Promise<Ledger | undefined> {
  const info = await conn.getAccountInfo(ledgerPda(player));
  return info ? decodeLedger(info.data) : undefined;
}

/**
 * The one base transaction that buys a round. Opens and delegates the seat
 * when needed, and refills the escrow to one token account's rent: a round
 * wins at most one asset, so it opens at most one token account.
 */
export async function buyRoundIxs(
  base: Connection,
  player: PublicKey,
  operator: PublicKey,
  vault: Vault,
): Promise<TransactionInstruction[]> {
  // The round that ends a delegation is paid just before the seat comes back
  // to the program, so wait for it. Otherwise this buy would not delegate it.
  const seat = await waitFor("the seat to return to base", async () => {
    const info = await base.getAccountInfo(seatPda(player));
    if (!info || info.owner.equals(PROGRAM_ID)) return { info };
    const { round } = decodeSeat(info.data);
    return round > 0 && round % ROUNDS_PER_DELEGATION === 0 ? undefined : { info };
  });
  const [escrow, escrowRent, tokenAccountRent] = await Promise.all([
    base.getBalance(escrowPda(player)),
    base.getMinimumBalanceForRentExemption(0),
    base.getMinimumBalanceForRentExemption(165),
  ]);
  const ixs: TransactionInstruction[] = [];
  if (!seat.info) ixs.push(openSeat(player, operator));
  if (!seat.info || seat.info.owner.equals(PROGRAM_ID)) ixs.push(delegateSeat(player));
  ixs.push(buyRound(player, vault.usdcMint));
  const shortfall = escrowRent + tokenAccountRent - escrow;
  if (shortfall > 0) {
    // The Delegation Program's own top-up would add the escrow's rent again.
    ixs.push(SystemProgram.transfer({ fromPubkey: player, toPubkey: escrowPda(player), lamports: shortfall }));
  }
  return ixs;
}

// RoundNotBought, or Anchor's AccountNotInitialized for a first-ever Ledger.
const LEDGER_STALE = /0x1779|0xbc4|"Custom":\s*(6009|3012)/;

/**
 * Starts the round just bought and waits for its board. Sends again while the
 * ER's copy of the Ledger is behind base, or when the draw is late.
 */
export function startBoughtRound(
  er: Connection,
  operator: Keypair,
  player: PublicKey,
  playerBox: number,
  round: number,
): Promise<Seat> {
  let requestedAt = 0;
  return waitFor("this round's board", async () => {
    const seat = await fetchSeat(er, player);
    if (seat?.round === round && seat.phase.kind !== "Shuffling") return seat;
    if (Date.now() - requestedAt < VRF_RETRY_MS) return undefined;
    try {
      await send(er, operator, [startRound(operator.publicKey, player, playerBox)]);
      requestedAt = Date.now();
    } catch (e) {
      if (!LEDGER_STALE.test(String(e))) throw e;
    }
    return undefined;
  });
}

export interface PaidRound {
  round: number;
  playerBox: number;
  boxes: number[];
  board: number[];
  payout: Payout;
  signature: string;
}

const ROUND_PAID = Buffer.from(sha256("event:RoundPaid")).subarray(0, 8);

/** The RoundPaid event in a transaction's logs, if it paid a round. */
export function parseRoundPaid(logs: string[], signature: string): PaidRound | undefined {
  for (const line of logs) {
    if (!line.startsWith("Program data: ")) continue;
    const data = Buffer.from(line.slice("Program data: ".length), "base64");
    if (!data.subarray(0, 8).equals(ROUND_PAID)) continue;
    return {
      round: data.readUInt32LE(40),
      playerBox: data[44],
      boxes: [...data.subarray(45, 53)],
      board: [...data.subarray(53, 61)],
      payout: decodePayout(data, 61),
      signature,
    };
  }
  return undefined;
}

/** Newest paid rounds first, read from the transactions that touched the Ledger. */
export async function recentRounds(base: Connection, player: PublicKey, limit = 20): Promise<PaidRound[]> {
  const signatures = await base.getSignaturesForAddress(ledgerPda(player), { limit });
  const rounds = await Promise.all(
    signatures.filter((s) => !s.err).map(async ({ signature }) => {
      // Raw RPC: MagicBlock settles with v1 transactions, which web3.js may not decode.
      const response = await fetch(base.rpcEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getTransaction",
          params: [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 1 }],
        }),
      });
      const body = (await response.json()) as { result?: { meta?: { logMessages?: string[] } } };
      return parseRoundPaid(body.result?.meta?.logMessages ?? [], signature);
    }),
  );
  return rounds.filter((round) => round !== undefined);
}

export async function fetchVault(conn: Connection): Promise<Vault> {
  const info = await conn.getAccountInfo(vaultPda());
  if (!info) throw new Error("vault not initialized; run npm run setup");
  return decodeVault(info.data);
}
