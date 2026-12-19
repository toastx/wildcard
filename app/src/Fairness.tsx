import { useEffect, useState } from "react";
import type { Connection, PublicKey } from "@solana/web3.js";
import * as deal from "../../client/deal.ts";
import * as fair from "../../client/fair.ts";
import { usd } from "./labels.ts";

interface Props {
  player: PublicKey;
  base: Connection;
  er: Connection;
  /** Newest first. */
  rounds: deal.PaidRound[];
  /** Index into `rounds` to show first. */
  start: number;
  onClose: () => void;
}

/** Replays a round's VRF draws, read over RPC: number, modulo, card. */
export function Fairness({ player, base, er, rounds, start, onClose }: Props) {
  const [index, setIndex] = useState(start);
  const [checks, setChecks] = useState<fair.Check[]>();
  const [error, setError] = useState("");
  const round = rounds[index];

  useEffect(() => {
    let live = true;
    setChecks(undefined);
    setError("");
    Promise.all([fair.fetchDraws(er, player, round.round), fair.fetchOracleKey(base)])
      .then(([draws, key]) => live && setChecks(fair.checkRound(round, draws, key)))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [round.signature, er]);

  return (
    <dialog className="fair" ref={(d) => void (d && !d.open && d.showModal())} onClose={onClose}>
      <div>
        <div className="row">
          <button aria-label="Older round" disabled={index === rounds.length - 1} onClick={() => setIndex(index + 1)}>
            ‹
          </button>
          <b>Round #{round.round}</b>
          <button aria-label="Newer round" disabled={index === 0} onClick={() => setIndex(index - 1)}>
            ›
          </button>
          <button aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        {error ? (
          <div className="error">{error}</div>
        ) : checks ? (
          <Replay key={round.signature} round={round} checks={checks} />
        ) : (
          <div className="status">Loading...</div>
        )}
      </div>
    </dialog>
  );
}

// The replay is a clock. Each draw runs a few spins per modulo, then rests.
const TICK_MS = 90;
const REST = 12;

function Replay({ round, checks }: { round: deal.PaidRound; checks: fair.Check[] }) {
  const [still] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [at, setAt] = useState(0);
  const [tick, setTick] = useState(still ? 1000 : 0);
  const [playing, setPlaying] = useState(!still);

  const check = checks[at];
  const isBoard = check.boxIdx === undefined;
  const steps = isBoard
    ? fair.shuffleSteps(fair.randomnessOf(check.proof)).map((s) => ({ number: BigInt(s.number), of: s.at + 1, pick: s.pick }))
    : [{ number: check.number, of: check.left.length, pick: Number(check.number % BigInt(check.left.length)) }];
  const spins = isBoard ? 5 : 16;
  const step = Math.min(Math.floor(tick / spins), steps.length - 1);
  const landed = tick >= steps.length * spins;
  const { number, of, pick } = steps[step];

  useEffect(() => {
    if (landed && !playing) return;
    const id = setTimeout(() => {
      if (tick < steps.length * spins + REST) return setTick(tick + 1);
      if (at === checks.length - 1) return setPlaying(false);
      setAt(at + 1);
      setTick(0);
    }, TICK_MS);
    return () => clearTimeout(id);
  }, [tick, at, playing]);

  const show = (i: number, play: boolean) => {
    setAt(i);
    setTick(still ? 1000 : 0);
    setPlaying(play && !still);
  };

  // While the board shuffles, cards hold the assets as they stand after the last finished swap.
  const board = !isBoard || landed ? round.board : step === 0 ? [...round.board.keys()] : fair.shuffleSteps(fair.randomnessOf(check.proof))[step - 1].board;
  const slots = isBoard ? [...round.board.keys()] : check.left;
  // A shuffle step swaps two cards; a box draw sweeps the cards and stops on one.
  const lit = isBoard ? (landed ? [] : [pick, of - 1]) : [landed ? pick : tick % of];

  return (
    <>
      <div className="draws">
        {checks.map((c, i) => (
          <button key={c.signature} className={i === at ? "on" : ""} onClick={() => show(i, false)}>
            {c.boxIdx === undefined ? "Shuffle" : `Box ${c.boxIdx + 1}`}
          </button>
        ))}
        <button aria-label="Replay the round" onClick={() => show(0, true)}>
          ▶
        </button>
      </div>

      <Field name="VRF number" value={isBoard ? Buffer.from(fair.randomnessOf(check.proof)).toString("hex") : String(check.number)} />

      <div className="sum">
        {isBoard ? String(number) : `${String(number).slice(0, 4)}…${String(number).slice(-4)}`} % {of} ={" "}
        <b>{landed || isBoard ? pick : tick % of}</b>
      </div>

      <div className="cards">
        {slots.map((slot, i) => (
          <div key={slot} className={`card ${lit.includes(i) ? "lit" : ""} ${landed && !isBoard && i === pick ? "won" : ""}`}>
            <small>{i}</small>
            <b>{usd(deal.PRIZE_CENTS[slot])}</b>
            <small>{deal.ASSETS[board[slot]]}</small>
          </div>
        ))}
      </div>

      <Field name="VRF transaction" value={check.signature} ok={check.ok} />
    </>
  );
}

function Field({ name, value, ok }: { name: string; value: string; ok?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [value]);
  return (
    <label>
      <span>
        {name} {ok !== undefined && <b className={ok ? "good" : "bad"}>{ok ? "✓ verified" : "✗ does not match"}</b>}
      </span>
      <div className="field row">
        <span>{value}</span>
        <button aria-label={`Copy ${name}`} onClick={() => navigator.clipboard.writeText(value).then(() => setCopied(true))}>
          {copied ? "✓" : "⧉"}
        </button>
      </div>
    </label>
  );
}
