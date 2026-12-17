import { useEffect, useMemo, useRef, useState } from "react";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import "@solana/wallet-adapter-react-ui/styles.css";
import * as deal from "../../client/deal.ts";

/** Offer a re-request once a VRF callback is this late (spec: timeout retry). */
const RETRY_AFTER_MS = 20_000;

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

// The operator is a burner key per game, kept in localStorage. It signs every
// ER transaction, so nothing between start and claim opens the wallet.
const operatorStorageKey = (game: PublicKey) => `deal.operator.${game.toBase58()}`;
const loadOperator = (game: PublicKey) => {
  const secret = localStorage.getItem(operatorStorageKey(game));
  return secret ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret))) : undefined;
};
const createOperator = (game: PublicKey) => {
  const operator = Keypair.generate();
  localStorage.setItem(operatorStorageKey(game), JSON.stringify([...operator.secretKey]));
  return operator;
};

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const payoutLabel = (p: deal.Payout) =>
  p.kind === "Usdc"
    ? `${usd(Number(p.amount / deal.USDC_PER_CENT))} USDC`
    : `${deal.PRIZE_NAMES[p.slot]} (worth ${usd(deal.PRIZE_CENTS[p.slot])})`;

/** Where the player's Game account lives right now. */
type Location = { at: "loading" } | { at: "none" } | { at: "base" } | { at: "er"; er: Connection };

function Table() {
  const { connection: base } = useConnection();
  const wallet = useWallet();
  const player = wallet.publicKey;
  const router = useMemo(() => deal.router(), []);

  const [location, setLocation] = useState<Location>({ at: "loading" });
  const [game, setGame] = useState<deal.Game>();
  const [vault, setVault] = useState<deal.Vault>();
  const [vaultUsdc, setVaultUsdc] = useState<string>();
  const [pick, setPick] = useState<number>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [requestedAt, setRequestedAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const busy = useRef(false);

  const gamePda = player && deal.gamePda(player);
  const operator = useMemo(() => gamePda && loadOperator(gamePda), [gamePda?.toBase58(), location.at]);

  // Vault and its USDC balance, for setup and the odds panel.
  useEffect(() => {
    deal.fetchVault(base).then(async (v) => {
      setVault(v);
      const balance = await base.getTokenAccountBalance(deal.ata(deal.vaultPda(), v.usdcMint));
      setVaultUsdc(balance.value.uiAmountString);
    }, (e) => setError(String(e)));
  }, [base, refresh]);

  // Find the game: absent, on base, or delegated to the ER the router names.
  useEffect(() => {
    if (!player || !gamePda) return;
    let live = true;
    (async () => {
      const info = await base.getAccountInfo(gamePda);
      if (!live) return;
      if (!info) {
        setGame(undefined);
        return setLocation({ at: "none" });
      }
      if (info.owner.equals(deal.PROGRAM_ID)) {
        setGame(deal.decodeGame(info.data));
        return setLocation({ at: "base" });
      }
      setStatus("Finding your rollup...");
      const fqdn = await deal.waitFor("the rollup", () => deal.erEndpoint(router, gamePda));
      if (live) setLocation({ at: "er", er: deal.erConnection(fqdn) });
      setStatus("");
    })().catch((e) => setError(String(e)));
    return () => {
      live = false;
    };
  }, [player?.toBase58(), base, router, refresh]);

  // Live Game state from the ER.
  useEffect(() => {
    if (location.at !== "er" || !player || !gamePda) return;
    const { er } = location;
    deal.fetchGame(er, player).then((g) => g && setGame(g));
    const id = er.onAccountChange(
      gamePda,
      (info) => {
        if (info.owner.equals(deal.PROGRAM_ID)) setGame(deal.decodeGame(info.data));
      },
      { commitment: "confirmed" },
    );
    return () => void er.removeAccountChangeListener(id);
  }, [location]);

  // Clock for the VRF retry button.
  useEffect(() => {
    if (game?.phase.kind !== "Revealing") return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [game?.phase.kind]);

  async function run(label: string, action: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setError("");
    setStatus(label);
    try {
      await action();
      setStatus("");
    } catch (e) {
      setStatus("");
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  /** Base transaction signed by the wallet: start and claim only. */
  async function sendWithWallet(...ixs: TransactionInstruction[]) {
    const latest = await base.getLatestBlockhash();
    const tx = new Transaction({ feePayer: player!, ...latest }).add(...ixs);
    const signature = await wallet.sendTransaction(tx, base);
    const { value } = await base.confirmTransaction({ signature, ...latest }, "confirmed");
    if (value.err) throw new Error(`transaction failed: ${JSON.stringify(value.err)}`);
  }

  /** ER transaction signed and paid by the zero-lamport operator. */
  async function sendOnEr(ix: TransactionInstruction) {
    if (location.at !== "er" || !operator) throw new Error("no rollup session for this game");
    await deal.send(location.er, operator, [ix]);
  }

  const start = () =>
    run("Starting: approve 5 USDC in your wallet...", async () => {
      const op = createOperator(gamePda!);
      const validator = await deal.closestValidator(router);
      // start_game and delegate_game share one transaction, one popup.
      await sendWithWallet(
        deal.startGame(player!, vault!.usdcMint, op.publicKey, pick!),
        deal.delegateGame(player!, validator),
      );
      setPick(undefined);
      setRefresh((n) => n + 1);
    });

  const open = (boxIdx: number) =>
    run("", async () => {
      await sendOnEr(deal.openBox(operator!.publicKey, player!, boxIdx));
      setRequestedAt(Date.now());
    });

  const answer = (takeDeal: boolean) =>
    run(takeDeal ? "Deal!" : "No deal.", () => sendOnEr(deal.answer(operator!.publicKey, player!, takeDeal)));

  const finishAndClaim = (payout: deal.Payout) =>
    run("Settling on Solana...", async () => {
      if (location.at === "er") {
        await sendOnEr(deal.finish(operator!.publicKey, player!));
        await deal.waitFor("settlement", async () =>
          (await base.getAccountInfo(gamePda!))?.owner.equals(deal.PROGRAM_ID) || undefined,
        );
      }
      setStatus("Claim: approve in your wallet...");
      await sendWithWallet(deal.claim(player!, deal.payoutMint(payout, vault!)));
      localStorage.removeItem(operatorStorageKey(gamePda!));
      setRefresh((n) => n + 1);
    });

  const phase = game?.phase;
  const forced = game && deal.forcedBox(game);
  const canOpen = (i: number) =>
    phase?.kind === "Choose" && game!.boxes[i] === deal.HIDDEN && (forced === undefined ? i !== game!.playerBox : i === forced);

  function boxLabel(i: number) {
    const slot = game?.boxes[i];
    if (slot !== undefined && slot !== deal.HIDDEN) return `${deal.PRIZE_NAMES[slot]} ${usd(deal.PRIZE_CENTS[slot])}`;
    if (phase?.kind === "Revealing" && phase.boxIdx === i) return "drawing...";
    return game?.playerBox === i ? `#${i + 1} yours` : `#${i + 1}`;
  }

  function prompt() {
    if (!player) return "Connect a wallet to play.";
    if (location.at === "loading") return "Loading...";
    if (location.at === "none") return pick === undefined ? "Pick your box." : `Box #${pick + 1} is yours. Start when ready.`;
    if (location.at === "er" && !operator) return "This game's session key is in another browser. Resume it there.";
    switch (phase?.kind) {
      case "Choose":
        return forced === undefined ? "Open a box." : "Six boxes open. Open your own box.";
      case "Revealing":
        return `Drawing box #${phase.boxIdx + 1} with VRF...`;
      case "Offer":
        return "The banker is calling.";
      case "Settled":
        return `You won ${payoutLabel(phase.payout)}.`;
      default:
        return "";
    }
  }

  return (
    <main>
      <header>
        <h1>Deal or No Deal</h1>
        <WalletMultiButton />
      </header>

      <section style={{ display: "grid", gap: 16, alignContent: "start" }}>
        <div className="boxes">
          {[...Array(deal.BOXES).keys()].map((i) => {
            const revealed = game !== undefined && game.boxes[i] !== deal.HIDDEN;
            const choosing = location.at === "none";
            const classes = [
              "box",
              (choosing ? pick === i : game?.playerBox === i) && "mine",
              revealed && "open",
              phase?.kind === "Revealing" && phase.boxIdx === i && "drawing",
            ];
            return (
              <button
                key={i}
                className={classes.filter(Boolean).join(" ")}
                disabled={choosing ? !player : !canOpen(i)}
                onClick={() => (choosing ? setPick(i) : open(i))}
              >
                {choosing ? `#${i + 1}` : boxLabel(i)}
              </button>
            );
          })}
        </div>

        <div className="status">{status || prompt()}</div>
        {error && <div className="status error">{error}</div>}

        <div style={{ display: "flex", gap: 10 }}>
          {location.at === "none" && player && (
            <button className="action" disabled={pick === undefined || !vault} onClick={start}>
              Start: pay {usd(deal.ENTRY_CENTS)} USDC
            </button>
          )}
          {phase?.kind === "Revealing" && now - requestedAt > RETRY_AFTER_MS && (
            <button className="action secondary" onClick={() => open(phase.boxIdx)}>
              No randomness yet: retry
            </button>
          )}
          {phase?.kind === "Settled" && (location.at === "base" || operator) && (
            <button className="action" onClick={() => finishAndClaim(phase.payout)}>
              {location.at === "er" ? "Settle and claim" : "Claim"}
            </button>
          )}
        </div>
      </section>

      <OddsPanel game={game} vaultUsdc={vaultUsdc} />

      {phase?.kind === "Offer" && game && (
        <div className="modal">
          <div>
            <div>The banker offers</div>
            <div className="offer">{usd(deal.offerCents(game)!)}</div>
            <div>{deal.offerPct(deal.opened(game))}% of the remaining average</div>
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

/** Mirrors the program's offer formula for display only. */
function OddsPanel({ game, vaultUsdc }: { game?: deal.Game; vaultUsdc?: string }) {
  const remaining = game ? deal.remaining(game) : [...Array(deal.BOXES).keys()];
  const sum = remaining.reduce((a, s) => a + deal.PRIZE_CENTS[s], 0);
  const avg = sum / remaining.length;
  const opened = game ? deal.opened(game) : 0;
  const nextOfferAt = [3, 5, 6].find((n) => n >= opened);
  const pct = nextOfferAt !== undefined ? deal.offerPct(nextOfferAt)! : undefined;
  return (
    <aside className="panel">
      <h3 style={{ marginTop: 0 }}>Odds</h3>
      <table>
        <tbody>
          {deal.PRIZE_CENTS.map((cents, s) => (
            <tr key={s} className={remaining.includes(s) ? "" : "gone"}>
              <td>{deal.PRIZE_NAMES[s]}</td>
              <td>{usd(cents)}</td>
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
