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

/** One modulo: `number % cards.length` picks a card, which fills a slot. */
interface Step {
  number: bigint;
  cards: { title: string; note?: string }[];
  slot: number;
  fill: string;
}

/** Slots to fill, those already filled, and the steps that fill the rest. */
function storyOf(round: deal.PaidRound, checks: fair.Check[], at: number) {
  const { boxIdx, number, left, proof } = checks[at];
  const asset = (slot: number) => deal.ASSETS[round.board[slot]];
  const cents = (slot: number) => usd(deal.PRIZE_CENTS[slot]);
  if (boxIdx === undefined) {
    const steps: Step[] = fair.shuffleSteps(fair.randomnessOf(proof)).map((s) => ({
      number: BigInt(s.number),
      cards: s.pool.map((a) => ({ title: deal.ASSETS[a] })),
      slot: s.at,
      fill: deal.ASSETS[s.pool[s.pick]],
    }));
    // One asset is left for the top prize, so nothing is drawn for it.
    const last = { slot: 0, fill: asset(0) };
    return { slots: deal.PRIZE_CENTS.map((_, slot) => cents(slot)), filled: [], steps, last };
  }
  const prize = (slot: number) => `${cents(slot)} ${asset(slot)}`;
  const filled = checks.slice(1, at).map((c) => ({ slot: c.boxIdx!, fill: prize(round.boxes[c.boxIdx!]) }));
  const cards = left.map((slot) => ({ title: cents(slot), note: asset(slot) }));
  const steps: Step[] = [{ number, cards, slot: boxIdx, fill: prize(fair.slotFrom(number, left)) }];
  return { slots: round.boxes.map((_, i) => `Box ${i + 1}`), filled, steps };
}

// The replay is a clock: each step sweeps its cards, then holds on the pick.
const TICK_MS = 90;

function Replay({ round, checks }: { round: deal.PaidRound; checks: fair.Check[] }) {
  const [still] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [at, setAt] = useState(0);
  const [tick, setTick] = useState(still ? Infinity : 0);
  const [playing, setPlaying] = useState(!still);

  const check = checks[at];
  const story = storyOf(round, checks, at);
  const { steps } = story;
  const [sweep, hold] = steps.length > 1 ? [5, 6] : [14, 12];
  const end = steps.length * (sweep + hold);
  const current = Math.min(Math.floor(tick / (sweep + hold)), steps.length - 1);
  const landed = tick >= end || tick % (sweep + hold) >= sweep;
  const { number, cards, slot } = steps[current];
  const pick = Number(number % BigInt(cards.length));
  const lit = landed ? pick : tick % cards.length;
  const filled = new Map(
    [...story.filled, ...steps.slice(0, landed ? current + 1 : current), ...(tick >= end && story.last ? [story.last] : [])].map(
      (f) => [f.slot, f.fill],
    ),
  );

  useEffect(() => {
    if (tick >= end && !playing) return;
    const id = setTimeout(() => {
      if (tick < end) return setTick(tick + 1);
      if (at === checks.length - 1) return setPlaying(false);
      setAt(at + 1);
      setTick(0);
    }, tick < end ? TICK_MS : 800);
    return () => clearTimeout(id);
  }, [tick, at, playing]);

  const show = (i: number, play: boolean) => {
    setAt(i);
    setTick(still ? Infinity : 0);
    setPlaying(play && !still);
  };

  const digits = String(number);
  return (
    <>
      <div className="draws">
        {checks.map((c, i) => (
          <button key={c.signature} className={i === at ? "on" : ""} onClick={() => show(i, false)}>
            {c.boxIdx === undefined ? "Assets" : `Box ${c.boxIdx + 1}`}
          </button>
        ))}
        <button aria-label="Replay the round" onClick={() => show(0, true)}>
          ▶
        </button>
      </div>

      <Field
        name="VRF number"
        value={check.boxIdx === undefined ? Buffer.from(fair.randomnessOf(check.proof)).toString("hex") : digits}
      />

      <div className="sum">
        {digits.length > 10 ? `${digits.slice(0, 4)}…${digits.slice(-4)}` : digits} % {cards.length} = <b>{lit}</b>
      </div>

      <div className="cards">
        {cards.map((card, i) => (
          <div key={card.title} className={`card ${i === lit ? (landed ? "won" : "lit") : ""}`}>
            <small>{i}</small>
            <b>{card.title}</b>
            {card.note && <small>{card.note}</small>}
          </div>
        ))}
      </div>

      <div className="slots">
        {story.slots.map((name, i) => (
          <div key={name} className={i === slot && tick < end ? "lit" : ""}>
            <small>{name}</small>
            <b>{filled.get(i) ?? "?"}</b>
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
