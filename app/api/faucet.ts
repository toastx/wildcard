// Vercel function: gives a new wallet 50 test USDC and SOL for fees, once.
// The faucet key lives only in the FAUCET_KEY env var (faucet.keypair.json's
// contents), never in the browser. `npm run faucet` funds it.
//
// Self-contained on purpose: Vercel functions cannot import client/deal.ts.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";

const RPC = "https://rpc.magicblock.app/devnet";
/** The vault's USDC mint. scripts/check-faucet.ts checks it still matches. */
export const USDC_MINT = new PublicKey("AtCNSKDa3o5kq9uc4Yj9QiX51MxTmeBsxHyjfYz8YRez");
/** 10 rounds, and SOL for the seat, its renewals and fees. */
export const FAUCET_USDC = 50_000_000n;
export const FAUCET_LAMPORTS = 50_000_000;

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const ata = (owner: PublicKey) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), USDC_MINT.toBuffer()], ATA_PROGRAM)[0];

/** Creating the player's USDC account fails if it exists, so each wallet claims once. */
export function faucetIxs(faucet: PublicKey, player: PublicKey): TransactionInstruction[] {
  const to = ata(player);
  const data = Buffer.alloc(9);
  data.writeUInt8(3); // SPL Token Transfer
  data.writeBigUInt64LE(FAUCET_USDC, 1);
  const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });
  return [
    new TransactionInstruction({
      programId: ATA_PROGRAM,
      keys: [
        meta(faucet, true, true),
        meta(to, false, true),
        meta(player, false, false),
        meta(USDC_MINT, false, false),
        meta(SystemProgram.programId, false, false),
        meta(TOKEN_PROGRAM, false, false),
      ],
      data: Buffer.alloc(0),
    }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [meta(ata(faucet), false, true), meta(to, false, true), meta(faucet, true, false)],
      data,
    }),
    SystemProgram.transfer({ fromPubkey: faucet, toPubkey: player, lamports: FAUCET_LAMPORTS }),
  ];
}

// The game may be served from another domain. Its POST sends text/plain, so no preflight.
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "access-control-allow-origin": "*" } });

// ponytail: no rate limit, so a script with fresh addresses can drain the SOL. Add a per-IP limit (Vercel KV) if that happens.
export async function POST(request: Request) {
  const secret = process.env.FAUCET_KEY;
  if (!secret) return reply({ error: "The faucet is not set up." }, 503);
  let player: PublicKey;
  try {
    player = new PublicKey((await request.json()).player);
  } catch {
    return reply({ error: "That is not a wallet address." }, 400);
  }
  const conn = new Connection(RPC, "confirmed");
  if (await conn.getAccountInfo(ata(player))) {
    return reply({ error: "This wallet already has test USDC." }, 409);
  }
  const faucet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
  try {
    const signature = await sendAndConfirmTransaction(conn, new Transaction().add(...faucetIxs(faucet.publicKey, player)), [faucet]);
    return reply({ signature });
  } catch (e) {
    console.error(e);
    return reply({ error: "The faucet could not pay out. It may be empty." }, 500);
  }
}
