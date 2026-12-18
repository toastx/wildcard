import { useEffect, useMemo, useRef, useState } from "react";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import "@solana/wallet-adapter-react-ui/styles.css";
import * as deal from "../../client/deal.ts";
import * as fair from "../../client/fair.ts";

/** Offer a manual claim once an automatic payout is this late. */
const COLLECT_AFTER_MS = 30_000;

export default function App() {
  return (
    <ConnectionProvider endpoint={deal.BASE_RPC}>
      <WalletProvider wallets={[]} autoConnect>
        <WalletModalProvider>
          <Table />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

// The operator key signs every ER transaction, so play opens no wallet popups.
// It comes from a wallet signature: localStorage only saves signing again, and
// any other device gets the same key from the same wallet.
const operatorStorageKey = (player: PublicKey) => `deal.operator.${deal.seatPda(player).toBase58()}`;
const loadOperator = (player: PublicKey) => {
  const secret = localStorage.getItem(operatorStorageKey(player));
  return secret ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret))) : undefined;
};

const usd = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;
/** A prize slot's asset and value on this round's board. */
const prizeLabel = (slot: number, board: number[]) => `${usd(deal.PRIZE_CENTS[slot])} of ${deal.ASSETS[board[slot]]}`;
const payoutLabel = (p: deal.Payout, board: number[]) =>
  p.kind === "Usdc" ? `${usd(deal.payoutCents(p))} of USDC` : prizeLabel(p.slot, board);

function Table() {
  const { connection: base } = useConnection();
  const wallet = useWallet();
  const player = wallet.publicKey;
  const playerKey = player?.toBase58();
  const router = useMemo(() => deal.router(), []);

  const [vault, setVault] = useState<deal.Vault>();
  const [vaultUsdc, setVaultUsdc] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const [seat, setSeat] = useState<deal.Seat>();
  const [ledger, setLedger] = useState<deal.Ledger>();
  /** The rollup holding the seat, while it is delegated. */
  const [er, setEr] = useState<Connection>();
  const [savedOperator, setOperator] = useState<Keypair>();
  const [rounds, setRounds] = useState<deal.PaidRound[]>([]);
  const [pick, setPick] = useState<number>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [requestedAt, setRequestedAt] = useState(0);
  const [payingSince, setPayingSince] = useState(0);
  const [settleFailed, setSettleFailed] = useState(false);
  const [now, setNow] = useState(Date.now());
  const busy = useRef(false);

  const bought = ledger?.roundsBought ?? 0;
  const paid = ledger?.roundsPaid ?? 0;
  const phase = seat?.phase;
  // A saved key only counts if it is the one this seat accepts.
  const operator = savedOperator && (!seat || seat.operator.equals(savedOperator.publicKey)) ? savedOperator : undefined;
  const stage = !loaded
    ? "loading"
    : bought === paid
      ? "buy"
      : bought === (seat?.round ?? 0) + 1 || phase?.kind === "Shuffling"
        ? "start"
        : phase?.kind === "Settled"
          ? "paying"
          : "play";
  const choosing = stage === "buy" || stage === "start";

  // Vault and its USDC balance, for setup and the odds panel.
  useEffect(() => {
    deal.fetchVault(base).then(async (v) => {
      setVault(v);
      const balance = await base.getTokenAccountBalance(deal.ata(deal.vaultPda(), v.usdcMint));
      setVaultUsdc(balance.value.uiAmountString);
    }, (e) => setError(String(e)));
  }, [base, paid]);

  // Find the player's seat: none, on base, or delegated to the ER the router names.
  useEffect(() => {
    setLoaded(false);
    setSeat(undefined);
    setLedger(undefined);
    setEr(undefined);
    setPick(undefined);
    if (!player) return;
    setOperator(loadOperator(player));
    let live = true;
    (async () => {
      const [info, l] = await Promise.all([base.getAccountInfo(deal.seatPda(player)), deal.fetchLedger(base, player)]);
      let rollup: Connection | undefined;
      let s = info ? deal.decodeSeat(info.data) : undefined;
      if (info && !info.owner.equals(deal.PROGRAM_ID)) {
        rollup = await findRollup(player);
        s = (await deal.fetchSeat(rollup, player)) ?? s;
      }
      if (!live) return;
      setSeat(s);
      setLedger(l);
      setEr(rollup);
      setLoaded(true);
    })().catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [playerKey, base, router]);

  // Live seat state from the ER.
  useEffect(() => {
    if (!er || !player) return;
    const id = er.onAccountChange(
      deal.seatPda(player),
      (info) => {
        if (info.owner.equals(deal.PROGRAM_ID)) setSeat(deal.decodeSeat(info.data));
      },
      { commitment: "confirmed" },
    );
    return () => void er.removeAccountChangeListener(id);
  }, [er, playerKey]);

  // A finished round settles itself; the payout rides on that commit.
  useEffect(() => {
    if (stage === "play" && phase?.kind === "Won" && operator && er && vault) void settle();
  }, [stage, phase?.kind, seat?.round, operator?.publicKey.toBase58(), er, vault]);

  // Watch base for the payout.
  useEffect(() => {
    if (stage !== "paying" || !player) return;
    setPayingSince(Date.now());
    const id = setInterval(() => {
      setNow(Date.now());
      deal.fetchLedger(base, player).then((l) => l && setLedger(l), () => {});
    }, 2000);
    return () => {
      clearInterval(id);
      setPayingSince(0);
    };
  }, [stage, playerKey, base]);

  useEffect(() => {
    setRounds([]);
    if (!player || paid === 0) return;
    let live = true;
    deal.recentRounds(base, player).then((r) => live && setRounds(r), () => {});
    return () => {
      live = false;
    };
  }, [playerKey, paid, base]);

  // Clock for the VRF retry button.
  useEffect(() => {
    if (phase?.kind !== "Revealing") return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [phase?.kind]);

  async function run(label: string, action: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setError("");
    setStatus(label);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStatus("");
      busy.current = false;
    }
  }

  const findRollup = async (owner: PublicKey) =>
    deal.erConnection(await deal.waitFor("the rollup", () => deal.erEndpoint(router, deal.seatPda(owner))));

  /** Base transaction signed by the wallet: buying a round, or collecting. */
  async function sendWithWallet(...ixs: TransactionInstruction[]) {
    const latest = await base.getLatestBlockhash();
    const tx = new Transaction({ feePayer: player!, ...latest }).add(...ixs);
    const signature = await wallet.sendTransaction(tx, base);
    const { value } = await base.confirmTransaction({ signature, ...latest }, "confirmed");
    if (value.err) throw new Error(`transaction failed: ${JSON.stringify(value.err)}`);
  }

  /** ER transaction signed and paid by the zero-lamport operator. */
  async function sendOnEr(ix: TransactionInstruction) {
    if (!er || !operator) throw new Error("not connected to your seat");
    await deal.send(er, operator, [ix]);
  }

  /** The operator key, from this browser or from a free wallet signature. */
  async function unlock(): Promise<Keypair> {
    if (operator) return operator;
    if (!wallet.signMessage) throw new Error("This wallet cannot sign messages, which the game needs.");
    setStatus("Sign the message in your wallet. It is free.");
    const key = deal.operatorFromSignature(await wallet.signMessage(deal.operatorMessage(player!)));
    if (seat && !seat.operator.equals(key.publicKey)) {
      throw new Error("Your wallet signed differently than when this seat was opened, so it cannot unlock it.");
    }
    localStorage.setItem(operatorStorageKey(player!), JSON.stringify([...key.secretKey]));
    setOperator(key);
    return key;
  }

  /** Buys a round if none is waiting, then starts it with the picked box. */
  const play = () =>
    run("", async () => {
      const key = await unlock();
      let round = bought;
      if (stage === "buy") {
        setStatus("Approve 5 USDC in your wallet...");
        await sendWithWallet(...(await deal.buyRoundIxs(base, player!, key.publicKey, vault!)));
        round += 1;
        setLedger(await deal.fetchLedger(base, player!));
      } else if (!er) {
        setStatus("Approve delegating your seat...");
        await sendWithWallet(deal.delegateSeat(player!));
      }
      setStatus("Drawing which asset goes on which prize...");
      const rollup = await findRollup(player!);
      setSeat(await deal.startBoughtRound(rollup, key, player!, pick!, round));
      setEr(rollup);
      setPick(undefined);
    });

  const open = (boxIdx: number) =>
    run("", async () => {
      await sendOnEr(deal.openBox(operator!.publicKey, player!, boxIdx));
      setRequestedAt(Date.now());
    });

  const answer = (takeDeal: boolean) =>
    run(takeDeal ? "Deal!" : "No deal.", () => sendOnEr(deal.answer(operator!.publicKey, player!, takeDeal)));

  async function settle() {
    setSettleFailed(false);
    try {
      await sendOnEr(deal.settle(operator!.publicKey, player!, vault!.validator));
    } catch (e) {
      setSettleFailed(true);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const collect = (payout: deal.Payout) =>
    run("Approve collecting in your wallet...", async () => {
      await sendWithWallet(deal.claim(player!, deal.payoutMint(payout, seat!.board, vault!)));
      setLedger(await deal.fetchLedger(base, player!));
    });

  const swap = seat && deal.swapBox(seat);
  const canOpen = (i: number) =>
    stage === "play" &&
    operator !== undefined &&
    phase?.kind === "Choose" &&
    swap === undefined &&
    seat!.boxes[i] === deal.HIDDEN &&
    i !== seat!.playerBox;

  /** The win, and after a final box, what the box left behind held. */
  function result(payout: deal.Payout) {
    const won = `You won ${payoutLabel(payout, seat!.board)}.`;
    if (payout.kind === "Usdc") return won;
    const [other] = deal.remaining(seat!);
    return `${won} The other box held ${prizeLabel(other, seat!.board)}.`;
  }

  function boxLabel(i: number) {
    const slot = seat?.boxes[i];
    if (slot !== undefined && slot !== deal.HIDDEN) return prizeLabel(slot, seat!.board);
    if (phase?.kind === "Revealing" && phase.boxIdx === i) return "drawing...";
    return seat?.playerBox === i ? `#${i + 1} yours` : `#${i + 1}`;
  }

  function prompt() {
    if (!player) return "Connect a wallet to play.";
    if (stage === "loading") return "Finding your seat...";
    if (choosing) {
      const last = stage === "buy" && phase?.kind === "Settled" ? `${result(phase.payout)} ` : "";
      return last + (pick === undefined ? "Pick your box." : `Box #${pick + 1} is yours. Start when ready.`);
    }
    if (!operator) return "Your round is still open. Unlock it on this device to continue.";
    switch (phase?.kind) {
      case "Choose":
        return swap === undefined ? "Open a box." : "Two boxes left. Keep yours or swap it?";
      case "Revealing":
        return `Drawing box #${phase.boxIdx + 1} with VRF...`;
      case "Offer":
        return "The banker is calling.";
      case "Won":
      case "Settled":
        return `${result(phase.payout)} Sending it to your wallet...`;
      default:
        return "";
    }
  }

  /** What this buy costs in SOL beyond the transaction fee, when it is notable. */
  const seatCost = !seat
    ? "Your first round also opens your seat: about 0.0055 SOL, once."
    : seat.round > 0 && seat.round % deal.ROUNDS_PER_DELEGATION === 0
      ? `This round also renews your seat for ${deal.ROUNDS_PER_DELEGATION} rounds: about 0.0034 SOL.`
      : "";

  return (
    <main>
      <header>
        <h1>Deal or No Deal</h1>
        <WalletMultiButton />
      </header>

      <section style={{ display: "grid", gap: 16, alignContent: "start" }}>
        <div className="boxes">
          {[...Array(deal.BOXES).keys()].map((i) => {
            const inRound = !choosing && seat !== undefined;
            const classes = [
              "box",
              (choosing ? pick === i : inRound && seat.playerBox === i) && "mine",
              inRound && seat.boxes[i] !== deal.HIDDEN && "open",
              inRound && phase?.kind === "Revealing" && phase.boxIdx === i && "drawing",
            ];
            return (
              <button
                key={i}
                className={classes.filter(Boolean).join(" ")}
                disabled={choosing ? !player : !canOpen(i)}
                onClick={() => (choosing ? setPick(i) : open(i))}
              >
                {inRound ? boxLabel(i) : `#${i + 1}`}
              </button>
            );
          })}
        </div>

        <div className="status">{status || prompt()}</div>
        {error && <div className="status error">{error}</div>}

        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          {choosing && player && (
            <button className="action" disabled={pick === undefined || !vault} onClick={play}>
              {stage === "buy" ? `Play: pay ${usd(deal.ENTRY_CENTS)} USDC` : "Start the round you bought"}
            </button>
          )}
          {stage === "buy" && <span className="status">{seatCost}</span>}
          {stage === "play" && !operator && (
            <button className="action" onClick={() => run("", async () => void (await unlock()))}>
              Unlock
            </button>
          )}
          {stage === "play" && operator && seat && swap !== undefined && (
            <>
              <button className="action" onClick={() => open(seat.playerBox)}>
                Open my box #{seat.playerBox + 1}
              </button>
              <button className="action secondary" onClick={() => open(swap)}>
                Swap for box #{swap + 1}
              </button>
            </>
          )}
          {stage === "play" && operator && phase?.kind === "Revealing" && now - requestedAt > deal.VRF_RETRY_MS && (
            <button className="action secondary" onClick={() => open(phase.boxIdx)}>
              No randomness yet: retry
            </button>
          )}
          {stage === "play" && phase?.kind === "Won" && settleFailed && (
            <button className="action" onClick={() => void settle()}>
              Send my winnings
            </button>
          )}
          {stage === "paying" && phase?.kind === "Settled" && payingSince > 0 && now - payingSince > COLLECT_AFTER_MS && (
            <button className="action" onClick={() => collect(phase.payout)}>
              Not here yet: collect it
            </button>
          )}
        </div>

        {player && ledger && <History player={player} base={base} er={er} ledger={ledger} rounds={rounds} />}
      </section>

      <OddsPanel seat={choosing ? undefined : seat} vaultUsdc={vaultUsdc} />

      {stage === "play" && operator && phase?.kind === "Offer" && seat && (
        <div className="modal">
          <div>
            <div>The banker offers</div>
            <div className="offer">{usd(deal.offerCents(seat)!)}</div>
            <div>{deal.offerPct(deal.opened(seat))}% of the remaining average</div>
            <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
              <button className="action" onClick={() => answer(true)}>
                Deal
              </button>
              <button className="action secondary" onClick={() => answer(false)}>
                No deal
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

interface HistoryProps {
  player: PublicKey;
  base: Connection;
  er?: Connection;
  ledger: deal.Ledger;
  rounds: deal.PaidRound[];
}

function History({ player, base, er, ledger, rounds }: HistoryProps) {
  const [checking, setChecking] = useState<number>();
  const [report, setReport] = useState<{ round: deal.PaidRound; checks: fair.Check[]; oracleKey: Uint8Array }>();
  const [error, setError] = useState("");

  async function check(round: deal.PaidRound) {
    setChecking(round.round);
    setReport(undefined);
    setError("");
    try {
      const [draws, oracleKey] = await Promise.all([fair.fetchDraws(er!, player, round.round), fair.fetchOracleKey(base)]);
      setReport({ round, oracleKey, checks: fair.checkRound(round, draws, oracleKey) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setChecking(undefined);
  }

  return (
    <div className="panel">
      <h3 style={{ marginTop: 0 }}>
        Your rounds: {ledger.roundsPaid}, profit {usd(deal.pnlCents(ledger))}
      </h3>
      <table>
        <tbody>
          {rounds.map((r) => (
            <tr key={r.signature}>
              <td>#{r.round}</td>
              <td>{r.payout.kind === "Usdc" ? "Deal" : "No deal"}</td>
              <td>{payoutLabel(r.payout, r.board)}</td>
              <td>{usd(deal.payoutCents(r.payout) - deal.ENTRY_CENTS)}</td>
              <td>
                <button className="action secondary" disabled={!er || checking !== undefined} onClick={() => check(r)}>
                  {checking === r.round ? "Checking..." : "Check it was fair"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {error && <div className="status error">{error}</div>}
      {report && <FairnessReport {...report} />}
    </div>
  );
}

/** Runs in the player's browser on public data, so the result does not rest on our word. */
function FairnessReport({ round, checks, oracleKey }: { round: deal.PaidRound; checks: fair.Check[]; oracleKey: Uint8Array }) {
  return (
    <div>
      <h3>
        Round #{round.round}:{" "}
        {checks.every((c) => c.ok) ? `fair, all ${checks.length} draws check out` : "NOT fair, a draw does not match"}
      </h3>
      <table>
        <tbody>
          {checks.map((c) => (
            <tr key={c.signature}>
              <td>{c.boxIdx === undefined ? "Which asset is on which prize" : `Box #${c.boxIdx + 1}`}</td>
              <td>{c.boxIdx === undefined ? "" : prizeLabel(round.boxes[c.boxIdx], round.board)}</td>
              <td>{c.ok ? "✓ matches" : "✗ does not match"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        Each result came from an outside randomness service that signs every draw. Your browser checked each signature
        with the service's public key, then replayed the round and compared it with what Solana recorded.
      </p>
      <p style={{ overflowWrap: "anywhere" }}>Public key: {new PublicKey(oracleKey).toBase58()}</p>
    </div>
  );
}

/** Mirrors the program's offer formula for display only. */
function OddsPanel({ seat, vaultUsdc }: { seat?: deal.Seat; vaultUsdc?: string }) {
  const remaining = seat ? deal.remaining(seat) : [...Array(deal.BOXES).keys()];
  const sum = remaining.reduce((a, s) => a + deal.PRIZE_CENTS[s], 0);
  const avg = sum / remaining.length;
  const opened = seat ? deal.opened(seat) : 0;
  const nextOfferAt = [3, 5, 6].find((n) => n >= opened);
  const pct = nextOfferAt !== undefined ? deal.offerPct(nextOfferAt)! : undefined;
  return (
    <aside className="panel">
      <h3 style={{ marginTop: 0 }}>Odds</h3>
      <table>
        <tbody>
          {deal.PRIZE_CENTS.map((cents, s) => (
            <tr key={s} className={remaining.includes(s) ? "" : "gone"}>
              <td>{usd(cents)}</td>
              <td>{seat ? deal.ASSETS[seat.board[s]] : "drawn at the start"}</td>
              <td>{remaining.includes(s) ? `1/${remaining.length}` : "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table style={{ marginTop: 12 }}>
        <tbody>
          <tr>
            <td>Remaining average</td>
            <td>{usd(avg)}</td>
          </tr>
          <tr>
            <td>{opened === nextOfferAt ? "Current offer" : `Offer after ${nextOfferAt ?? "-"} opens`}</td>
            <td>{pct === undefined ? "-" : `${pct}% = ${usd(Math.floor((pct * sum) / (100 * remaining.length)))}`}</td>
          </tr>
          <tr>
            <td>Vault USDC</td>
            <td>{vaultUsdc ?? "-"}</td>
          </tr>
        </tbody>
      </table>
      <p>
        Your box is worth {usd(3800 / 8)} on average against a {usd(deal.ENTRY_CENTS)} entry, so the house edge is at
        least 5%. Every offer is at most 95% of the remaining average, and playing on is worth exactly that average, so
        taking any deal only raises the edge. Worst case for the house is {usd(1500 - deal.ENTRY_CENTS)} per game.
      </p>
    </aside>
  );
}
