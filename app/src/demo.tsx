// A made-up round on the real screens, with no wallet and no chain. Dev only:
// `npm run dev`, then /demo.html. Boxes hold the design's sample round.
// It starts at the lobby, where paying is pretend too.
// ?still=<screen> opens on one screen, and ?still=fair on a real round's draws. ?names=design uses the mockup's stocks.
import "./polyfills";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PublicKey } from "@solana/web3.js";
import * as deal from "../../client/deal.ts";
import * as fair from "../../client/fair.ts";
import fixture from "../../scripts/fair-round.json";
import "./style.css";
import { Replay } from "./Fairness.tsx";
import { EMPTY, Table } from "./Game.tsx";
import { Loading } from "./Loading.tsx";
import { ASSET_LABELS, boxNo } from "./labels.ts";
import { HowTo, Odds } from "./Sheets.tsx";
import { Rename, Sign, useName } from "./Sign.tsx";

const query = new URLSearchParams(location.search);
if (query.get("names") === "design") {
  const stocks = [["Microsoft", "MS"], ["Google", "GO"], ["Amazon", "AM"], ["Meta", "ME"], ["S&P 500", "SP"]];
  stocks.forEach(([name, abbr], i) => (ASSET_LABELS[i + 3] = { name, abbr }));
}

/** Prize slot in each box. */
const INSIDE = [6, 1, 2, 4, 3, 0, 7, 5];
const DRAW_MS = 500;

/** The sample round with these boxes open. */
function sample(open: number[], phase: deal.Phase, playerBox = 2): deal.Seat {
  const boxes = INSIDE.map((slot, i) => (open.includes(i) ? slot : deal.HIDDEN));
  return { player: PublicKey.default, operator: PublicKey.default, round: 2, playerBox, boxes, board: [0, 1, 2, 3, 4, 5, 6, 7], phase };
}
const MID = [0, 1, 4, 7];
const SCREENS: Record<string, deal.Seat> = {
  fresh: sample([], { kind: "Choose" }),
  board: sample(MID, { kind: "Choose" }),
  call: sample([...MID, 3], { kind: "Offer" }),
  final: sample([...MID, 3, 6], { kind: "Choose" }),
  won: sample([...MID, 3, 6, 5], { kind: "Settled", payout: { kind: "Prize", slot: 0 } }, 5),
};

function Demo() {
  const [seat, setSeat] = useState(SCREENS[query.get("still") ?? ""] ?? EMPTY);
  const [round, setRound] = useState(2);
  const [pick, setPick] = useState<number>();
  const [paying, setPaying] = useState(false);
  const [asked, setAsked] = useState<number>();
  const [paid, setPaid] = useState(false);
  const [odds, setOdds] = useState(false);
  const [name = query.has("still") ? "toassst" : "", setName] = useName();
  const [help, setHelp] = useState(!name);
  const [renaming, setRenaming] = useState(false);
  const [loading, setLoading] = useState(!query.has("still"));

  const win = (next: deal.Seat) => {
    setSeat(next);
    setTimeout(setPaid, 6000, true);
  };
  const open = (box: number) => {
    setAsked(box);
    setTimeout(() => {
      setAsked(undefined);
      const boxes = seat.boxes.map((slot, i) => (i === box ? INSIDE[i] : slot));
      const next = { ...seat, boxes };
      if (deal.opened(seat) === deal.FINAL_OPENED) {
        return win({ ...next, playerBox: box, phase: { kind: "Settled", payout: { kind: "Prize", slot: INSIDE[box] } } });
      }
      setSeat({ ...next, phase: { kind: deal.offerPct(deal.opened(next)) ? "Offer" : "Choose" } });
    }, DRAW_MS);
  };
  const answer = (yes: boolean) => {
    if (!yes) return setSeat({ ...seat, phase: { kind: "Choose" } });
    const amount = BigInt(deal.offerCents(seat)!) * deal.UNITS_PER_CENT;
    win({ ...seat, phase: { kind: "Settled", payout: { kind: "Usdc", amount } } });
  };
  const again = () => {
    setPaid(false);
    setPick(undefined);
    setSeat(EMPTY);
    setRound(round + 1);
  };
  const play = () => {
    setPaying(true);
    setTimeout(() => {
      setPaying(false);
      setSeat({ ...sample([], { kind: "Choose" }, pick), round });
    }, 1200);
  };
  if (loading) return <Loading ready onDone={() => setLoading(false)} />;
  if (!name) return <Sign ready onSign={setName} />;
  return (
    <>
      <Table
        key={round}
        laid={round === 2}
        name={name}
        onRename={() => setRenaming(true)}
        onHelp={() => setHelp(true)}
        lobby={
          seat !== EMPTY
            ? undefined
            : {
                round,
                mine: pick,
                can: (i) => !paying && i !== pick,
                onPick: setPick,
                head: "PICK YOUR BOX",
                sub: paying ? "Drawing which asset goes on which prize..." : pick === undefined ? "Pick your box." : `Box ${boxNo(pick)} is yours. Start when ready.`,
                acts: (
                  <div className="acts">
                    <div>
                      <button className="btn" disabled={paying || pick === undefined} onClick={play}>
                        PLAY · $5
                      </button>
                    </div>
                  </div>
                ),
              }
        }
        {...{ seat, asked, paid }}
        busy={asked !== undefined}
        onOpen={open}
        onAnswer={answer}
        onAgain={again}
        onRounds={() => {}}
        onOdds={() => setOdds(true)}
        onCollect={() => setPaid(true)}
      />
      {renaming && <Rename {...{ name, setName }} onClose={() => setRenaming(false)} />}
      {help && <HowTo onClose={() => setHelp(false)} />}
      {odds && <Odds seat={seat} onClose={() => setOdds(false)} />}
    </>
  );
}

/** The round that scripts/check-fair.ts checks. */
function FairDemo() {
  const proof = Buffer.from(fixture.boardProof, "hex");
  const draws = [
    { round: fixture.round, opened: 0, proof, signature: "board" },
    ...fixture.draws.map((d) => ({ ...d, round: fixture.round, proof: Buffer.from(d.proof, "hex"), signature: `box ${d.boxIdx}` })),
  ];
  const played = { boxes: fixture.boxes, board: fair.boardFrom(fair.randomnessOf(proof)) };
  const checks = fair.checkRound(played, draws, Buffer.from(fixture.oracleKey, "hex"));
  const round: deal.PaidRound = { ...played, round: fixture.round, playerBox: 0, payout: { kind: "Prize", slot: 0 }, signature: "" };
  return (
    <dialog className="fair" open>
      <div>
        <Replay round={round} checks={checks} />
      </div>
    </dialog>
  );
}

createRoot(document.getElementById("root")!).render(query.get("still") === "fair" ? <FairDemo /> : <Demo />);
