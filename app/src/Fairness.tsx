import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { Connection, PublicKey } from "@solana/web3.js";
import * as deal from "../../client/deal.ts";
import * as fair from "../../client/fair.ts";
import { still } from "./juice.ts";
import { ASSET_LABELS, boxNo, prize } from "./labels.ts";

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
    <dialog className="fair" aria-label="Fairness replay" ref={(d) => void (d && !d.open && d.showModal())} onClose={(e) => (e.stopPropagation(), onClose())}>
      <div>
        <header>
          <button className="tab" aria-label="Previous round" disabled={index === rounds.length - 1} onClick={() => setIndex(index + 1)}>
            ‹
          </button>
          <span className="px">Round {String(round.round).padStart(2, "0")} · fairness</span>
          <button className="tab" aria-label="Next round" disabled={index === 0} onClick={() => setIndex(index - 1)}>
            ›
          </button>
          <button className="tab" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </header>
        {error ? (
          <div className="bad" role="alert">{error}</div>
        ) : checks ? (
          <Replay key={round.signature} round={round} checks={checks} />
        ) : (
          <div className="ask" role="status">Loading...</div>
        )}
      </div>
    </dialog>
  );
}

/** One modulo: `number % cards.length` picks a card, which fills a slot. */
interface Step {
  question: string;
  /** Where `number` sits in the transaction's random bytes. */
  bytes: [from: number, to: number];
  number: bigint;
  cards: string[];
  slot: number;
  /** What lands in the slot, and the line under it. */
  fill: [string, string];
}

/** Slots to fill, those already filled, and the steps that fill the rest. */
function storyOf(round: deal.PaidRound, checks: fair.Check[], at: number) {
  const { boxIdx, number, left, proof } = checks[at];
  const named = (slot: number): [string, string] => {
    const { name, value } = prize(slot, round.board);
    return [name, value];
  };
  if (boxIdx === undefined) {
    const steps: Step[] = fair.shuffleSteps(fair.randomnessOf(proof)).map((s, i) => ({
      question: `Which asset goes on ${prize(s.at).value}?`,
      bytes: [4 * i, 4 * i + 4],
      number: BigInt(s.number),
      cards: s.pool.map((a) => ASSET_LABELS[a].name),
      slot: s.at,
      fill: [ASSET_LABELS[s.pool[s.pick]].name, "drawn"],
    }));
    // One asset is left for the top prize, so nothing is drawn for it.
    const last = { slot: 0, fill: [named(0)[0], "last one"] as [string, string] };
    return { title: "Arranging the assets", slots: round.board.map((_, slot) => prize(slot).value), filled: [], steps, last };
  }
  const filled = checks.slice(1, at).map((c) => ({ slot: c.boxIdx!, fill: named(round.boxes[c.boxIdx!]) }));
  const steps: Step[] = [
    {
      question: `Which prize goes in box ${boxIdx + 1}?`,
      bytes: [0, 8],
      number,
      cards: left.map((slot) => named(slot)[0]),
      slot: boxIdx,
      fill: named(fair.slotFrom(number, left)),
    },
  ];
  return { title: "Filling the boxes", slots: round.boxes.map((_, i) => `BOX ${boxNo(i)}`), filled, steps };
}

// Each step rolls random digits, locks them left to right, then lands on the pick.
const TICK_MS = 50;
const LOCK_MS = 600;
const LAND_MS = 1500;
const HOLD_MS = 1300;

export function Replay({ round, checks }: { round: deal.PaidRound; checks: fair.Check[] }) {
  // Without motion, a draw shows its last step, with every slot filled.
  const first = (at: number) => (still() ? storyOf(round, checks, at).steps.length - 1 : 0);
  const [{ at, step, auto, roll }, setPlace] = useState({ at: 0, step: first(0), auto: !still(), roll: 0 });
  const [elapsed, setElapsed] = useState(still() ? LAND_MS : 0);

  const check = checks[at];
  const story = storyOf(round, checks, at);
  const { steps } = story;
  const { question, bytes, number, cards, slot } = steps[step];
  const pick = Number(number % BigInt(cards.length));
  const landed = elapsed >= LAND_MS;
  const lastStep = step === steps.length - 1;
  const finished = landed && lastStep;
  const filled = new Map(
    [...story.filled, ...steps.slice(0, landed ? step + 1 : step), ...(finished && story.last ? [story.last] : [])].map(
      (f) => [f.slot, f.fill],
    ),
  );

  const show = (at: number, step: number, auto: boolean) => {
    setPlace({ at, step, auto: auto && !still(), roll: roll + 1 });
    setElapsed(still() ? LAND_MS : 0);
  };

  useEffect(() => {
    if (still()) return;
    const started = performance.now();
    const id = setInterval(() => {
      const ms = performance.now() - started;
      setElapsed(ms);
      if (ms >= LAND_MS) clearInterval(id);
    }, TICK_MS);
    return () => clearInterval(id);
  }, [roll]);

  // A draw always plays through its own steps. REPLAY ALL goes on to the next draw.
  useEffect(() => {
    if (!landed || still()) return;
    if (lastStep && !auto) return;
    if (lastStep && at === checks.length - 1) return setPlace({ at, step, auto: false, roll });
    const id = setTimeout(() => (lastStep ? show(at + 1, 0, true) : show(at, step + 1, auto)), HOLD_MS);
    return () => clearTimeout(id);
  }, [landed, at, step, auto]);

  const full = String(number);
  const locked = Math.floor((Math.max(elapsed - LOCK_MS, 0) / (LAND_MS - LOCK_MS)) * full.length);
  const shown = landed ? full : full.slice(0, locked) + Array.from(full.slice(locked), () => Math.floor(Math.random() * 10)).join("");
  const hex = Buffer.from(fair.randomnessOf(check.proof)).toString("hex");
  const [from, to] = bytes.map((b) => 2 * b);
  const kind = check.boxIdx === undefined ? "asset" : "prize";
  return (
    <>
      <div className="tabs">
        {checks.map((c, i) => (
          <button key={c.signature} className={`tab ${i === at ? "on" : i < at ? "done" : ""}`} aria-pressed={i === at} onClick={() => show(i, first(i), false)}>
            {c.boxIdx === undefined ? "Assets" : `Box ${c.boxIdx + 1}`}
          </button>
        ))}
        <button className="tab play" onClick={() => (auto ? setPlace({ at, step, auto: false, roll }) : show(0, first(0), true))}>
          {auto ? "■ PLAYING" : "▶ REPLAY ALL"}
        </button>
      </div>

      <div>
        <h3 className="px">{story.title}</h3>
        <div className="ask">{question}</div>
      </div>

      <Field name="Draw record" value={check.signature} ok={check.ok} />
      <div>
        <Field name="Random number inside it" value={hex}>
          {hex.slice(0, from)}
          <mark>{hex.slice(from, to)}</mark>
          {hex.slice(to)}
        </Field>
        <div className="how">
          The gold part, read as a number, divided by the {cards.length} {kind}s left. The remainder picks the {kind}.
        </div>
      </div>

      <div className="px sum">
        <span className={`lcd ${full.length > 11 ? "long" : ""} ${landed ? "" : "spin"}`}>{shown}</span>
        <span>% {cards.length} =</span>
        <span key={String(landed)} className={`rest ${landed ? "" : "none"}`}>
          {landed ? pick : "?"}
        </span>
      </div>

      <div className="cands">
        {cards.map((card, i) => (
          <div key={`${at}.${step}.${card}`} className={`cand ${landed ? (i === pick ? "picked" : "miss") : ""}`} style={{ "--i": i } as CSSProperties}>
            <div className="px">{i}</div>
            {card}
          </div>
        ))}
      </div>

      <div className="boxes">
        {story.slots.map((name, i) => {
          const [main, note] = filled.get(i) ?? ["?", check.boxIdx === undefined ? "not drawn" : "sealed"];
          return (
            <div key={name} className={`bx ${i === slot ? "cur" : ""} ${i === slot && landed ? "new" : ""}`}>
              <div className="px no-label">{name}</div>
              <div className={`px fill ${main === "?" ? "none" : ""}`}>{main}</div>
              {note}
            </div>
          );
        })}
      </div>
    </>
  );
}

const COPY = "M5 1h9v9h-2V3H5z M2 5h9v10H2z";

/** A value with a copy button. `children` is how to show it, if not as plain text. */
function Field({ name, value, ok, children }: { name: string; value: string; ok?: boolean; children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [value]);
  return (
    <div>
      <div className="lbl">
        {name} {ok !== undefined && <span className={ok ? "good" : "bad"}>{ok ? "✓ verified" : "✗ does not match"}</span>}
      </div>
      <div className="field">
        <span className={`mono ${children ? "wrap" : ""}`}>{children ?? value}</span>
        <button className="ic" aria-label={`Copy ${name.toLowerCase()}`} onClick={() => navigator.clipboard.writeText(value).then(() => setCopied(true))}>
          {copied ? (
            "✓"
          ) : (
            <svg width="14" height="14" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true">
              <path d={COPY} fill="currentColor" />
            </svg>
          )}
        </button>
      </div>
    </div>
  );
}
