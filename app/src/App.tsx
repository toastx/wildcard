import { useEffect, useMemo, useRef, useState } from "react";
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, useWalletModal } from "@solana/wallet-adapter-react-ui";
import "@solana/wallet-adapter-react-ui/styles.css";
import * as deal from "../../client/deal.ts";
import { EMPTY, Table } from "./Game.tsx";
import { boxNo } from "./labels.ts";
import { Loading } from "./Loading.tsx";
import { HowTo, Odds, Rounds } from "./Sheets.tsx";
import { Rename, Sign, useName } from "./Sign.tsx";

export default function App() {
  return (
    <ConnectionProvider endpoint={deal.BASE_RPC}>
      <WalletProvider wallets={[]} autoConnect>
        <WalletModalProvider>
          <Game />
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

/** app/api/faucet.ts, deployed on its own Vercel project. It holds the key and pays. */
const FAUCET_URL = "https://wildcardap1.vercel.app/api/faucet";

function Game() {
  const { connection: base } = useConnection();
  const wallet = useWallet();
  const walletModal = useWalletModal();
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
  /** The box asked for, until its draw lands or the request fails. */
  const [asked, setAsked] = useState<number>();
  /** The finished round has been cleared, so the next one can be picked. */
  const [cleared, setCleared] = useState(true);
  /** Counts deals. Fresh cards are dealt each time it changes, and at no other time. */
  const [hand, setHand] = useState(0);
  const dealAgain = () => setHand((n) => n + 1);
  /** The hand on the table when the loading screen lifted. */
  const [firstHand, setFirstHand] = useState<number>();
  const [name, setName] = useName();
  const [renaming, setRenaming] = useState(false);
  const [paper, setPaper] = useState<"rounds" | "odds" | "help">();
  const [busyNow, setBusyNow] = useState(false);
  const [settleFailed, setSettleFailed] = useState(false);
  const [now, setNow] = useState(Date.now());
  /** Sign for the key once the wallet connects and its seat is found. */
  const [wantKey, setWantKey] = useState(false);
  /** The wallet has never held test USDC, so the faucet can fill it. */
  const [fresh, setFresh] = useState(false);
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
  const choosing = stage === "start" || (stage === "buy" && cleared);

  // A round seen in play stays on the table until the player clears it.
  useEffect(() => {
    if (stage === "play" || stage === "paying") setCleared(false);
  }, [stage]);

  // Forget the box asked for once it opens, so the next round starts clean.
  useEffect(() => {
    if (asked !== undefined && seat && seat.boxes[asked] !== deal.HIDDEN) setAsked(undefined);
  }, [asked, seat]);

  // Vault and its USDC balance, for setup and the odds panel.
  useEffect(() => {
    deal.fetchVault(base).then(async (v) => {
      setVault(v);
      const balance = await base.getTokenAccountBalance(deal.ata(deal.vaultPda(), v.usdcMint));
      setVaultUsdc(balance.value.uiAmountString);
    }, (e) => setError(String(e)));
  }, [base, paid]);

  useEffect(() => {
    setFresh(false);
    if (!player || !vault) return;
    base.getAccountInfo(deal.ata(player, vault.usdcMint)).then((info) => setFresh(info === null), () => {});
  }, [playerKey, vault, base]);

  // Find the player's seat: none, on base, or delegated to the ER the router names.
  useEffect(() => {
    if (seat) dealAgain();
    setLoaded(false);
    setSeat(undefined);
    setLedger(undefined);
    setEr(undefined);
    setPick(undefined);
    setCleared(true);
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
      // Cards already in play belong to another table than the one waiting here.
      if (s && l && l.roundsBought > l.roundsPaid && s.round === l.roundsBought) dealAgain();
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
    const id = setInterval(() => {
      deal.fetchLedger(base, player).then((l) => l && setLedger(l), () => {});
    }, 2000);
    return () => clearInterval(id);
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
    setBusyNow(true);
    setError("");
    setStatus(label);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStatus("");
      busy.current = false;
      setBusyNow(false);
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

  useEffect(() => {
    if (!wantKey || !loaded) return;
    setWantKey(false);
    void run("", async () => void (await unlock()));
  }, [wantKey, loaded]);

  const askKey = () => {
    setWantKey(true);
    if (!player) walletModal.setVisible(true);
  };

  /** Buys a round if none is waiting, then starts it with the picked box. */
  const play = () =>
    run("", async () => {
      const key = operator!;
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
      setAsked(boxIdx);
      try {
        await sendOnEr(deal.openBox(operator!.publicKey, player!, boxIdx));
        setRequestedAt(Date.now());
      } catch (e) {
        setAsked(undefined);
        throw e;
      }
    });

  const claimFree = () =>
    run("Counting out your chips...", async () => {
      const res = await fetch(FAUCET_URL, { method: "POST", body: JSON.stringify({ player: playerKey }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "The faucet is not answering.");
      setFresh(false);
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

  // A box stays asked for until its prize shows, even across a reload.
  const drawing = phase?.kind === "Revealing" ? phase.boxIdx : asked !== undefined && seat?.boxes[asked] === deal.HIDDEN ? asked : undefined;
  const late = phase?.kind === "Revealing" && now - requestedAt > deal.VRF_RETRY_MS;

  /** What this buy costs in SOL beyond the transaction fee, when it is notable. */
  const seatCost = !seat
    ? "Your first round also opens your seat: about 0.0055 SOL, once."
    : seat.round > 0 && seat.round % deal.ROUNDS_PER_DELEGATION === 0
      ? `This round also renews your seat for ${deal.ROUNDS_PER_DELEGATION} rounds: about 0.0034 SOL.`
      : "";

  function lobby(): { head: string; sub: string; action?: string; act?: () => void } {
    if (stage === "loading") return { head: "PICK YOUR BOX", sub: "Finding your seat..." };
    if (stage === "buy" && fresh) {
      return { head: "PICK YOUR BOX", sub: status || "New face? The house spots you 50 test USDC and some SOL, once.", action: "GET 50 FREE USDC", act: claimFree };
    }
    return {
      head: "PICK YOUR BOX",
      sub: status || (pick === undefined ? "Pick your box." : `Box ${boxNo(pick)} is yours. Start when ready.`),
      action: stage === "buy" ? "PLAY · $5" : "START YOUR ROUND",
      act: play,
    };
  }

  const { head, sub, action, act } = lobby();
  // Paying needs no key, so a finished round shows its result either way.
  const playing = !choosing && seat !== undefined && (operator !== undefined || stage === "paying" || stage === "buy");
  const locked = !choosing && seat !== undefined;
  if (firstHand === undefined) {
    return <Loading ready={!wallet.connecting && (!player || loaded || error !== "")} onDone={() => setFirstHand(hand)} />;
  }
  // The sheet is signed by a name and by the wallet that plays under it.
  if (!name || !operator) {
    const onSign = (next: string) => {
      if (!name) setPaper("help");
      setName(next);
    };
    return (
      <>
        <Sign name={name} ready={operator !== undefined} onUnlock={askKey} onSign={onSign} />
        {error && (
          <div className="pn err" role="alert">
            {error}
          </div>
        )}
      </>
    );
  }
  return (
    <>
      <Table
        key={hand}
        laid={hand === firstHand}
        name={name}
        onRename={() => setRenaming(true)}
        onHelp={() => setPaper("help")}
        seat={locked ? seat : EMPTY}
        lobby={
          playing
            ? undefined
            : {
                round: locked ? seat.round : stage === "start" ? bought : bought + 1,
                mine: locked ? seat.playerBox : pick,
                can: (i) => choosing && !busyNow && i !== pick,
                onPick: setPick,
                head,
                sub,
                acts: (
                  <div className="acts">
                    {action && (
                      <div>
                        <button className="btn" disabled={busyNow || !vault || (act === play && pick === undefined)} onClick={act}>
                          {action}
                        </button>
                      </div>
                    )}
                    <p>
                      {stage === "buy" && seatCost && <>{seatCost} </>}
                      <button className="link" onClick={() => setPaper("rounds")}>
                        My rounds
                      </button>{" "}
                      ·{" "}
                      <button className="link" onClick={() => void wallet.disconnect()}>
                        Disconnect {playerKey!.slice(0, 4)}…{playerKey!.slice(-4)}
                      </button>
                    </p>
                  </div>
                ),
              }
        }
        asked={drawing}
        busy={busyNow}
        paid={seat !== undefined && paid >= seat.round}
        onOpen={open}
        onAnswer={answer}
        onAgain={() => {
          setCleared(true);
          dealAgain();
        }}
        onRounds={() => setPaper("rounds")}
        onOdds={() => setPaper("odds")}
        onRetry={late ? () => open(phase.boxIdx) : undefined}
        onResend={phase?.kind === "Won" && settleFailed ? () => void settle() : undefined}
        onCollect={() => phase?.kind === "Settled" && collect(phase.payout)}
      />
      {renaming && <Rename {...{ name, setName }} onClose={() => setRenaming(false)} />}
      {paper === "rounds" && player && <Rounds {...{ player, base, er, ledger, rounds }} onClose={() => setPaper(undefined)} />}
      {paper === "odds" && <Odds seat={choosing ? undefined : seat} vaultUsdc={vaultUsdc} onClose={() => setPaper(undefined)} />}
      {paper === "help" && <HowTo onClose={() => setPaper(undefined)} />}
      {error && (
        <div className="pn err" role="alert">
          {error}
        </div>
      )}
    </>
  );
}
