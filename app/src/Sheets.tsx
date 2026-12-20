// The papers on the table's edge: past rounds and the odds.
import { useState, type ReactNode } from "react";
import type { Connection, PublicKey } from "@solana/web3.js";
import * as deal from "../../client/deal.ts";
import { Fairness } from "./Fairness.tsx";
import { payoutLabel, usd } from "./labels.ts";

function Paper({ over, name, onClose, children }: { over: string; name: string; onClose: () => void; children: ReactNode }) {
  return (
    <dialog className="paper" aria-label={name} ref={(d) => void (d && !d.open && d.showModal())} onClose={onClose}>
      <div className="head">
        <div>
          <div className="px over">{over}</div>
          <div className="px name">{name}</div>
        </div>
        <button className="close" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>
      {children}
    </dialog>
  );
}

const Line = ({ name, value }: { name: string; value: string }) => (
  <li className="row">
    <span className="nm">{name}</span>
    <span className="val">{value}</span>
  </li>
);

interface RoundsProps {
  player: PublicKey;
  base: Connection;
  er?: Connection;
  ledger?: deal.Ledger;
  rounds: deal.PaidRound[];
  onClose: () => void;
}

export function Rounds({ player, base, er, ledger, rounds, onClose }: RoundsProps) {
  const [checking, setChecking] = useState<number>();
  return (
    <Paper over="MY ROUNDS" name={`${ledger?.roundsPaid ?? 0} played`} onClose={onClose}>
      <ul>
        {rounds.map((r, i) => (
          <li key={r.signature} className="row">
            <span className="px">#{r.round}</span>
            <span className="nm">
              {r.payout.kind === "Usdc" ? "Deal" : "No deal"} · {payoutLabel(r.payout, r.board)}
            </span>
            <span className="val">{usd(deal.payoutCents(r.payout) - deal.ENTRY_CENTS)}</span>
            <button className="link" disabled={!er} onClick={() => setChecking(i)}>
              fairness
            </button>
          </li>
        ))}
      </ul>
      <div className="small">Profit over every round: {usd(ledger ? deal.pnlCents(ledger) : 0)}</div>
      {er && checking !== undefined && (
        <Fairness {...{ player, base, er, rounds }} start={checking} onClose={() => setChecking(undefined)} />
      )}
    </Paper>
  );
}

/** Mirrors the program's offer formula for display only. */
export function Odds({ seat, vaultUsdc, onClose }: { seat?: deal.Seat; vaultUsdc?: string; onClose: () => void }) {
  const left = seat ? deal.remaining(seat) : [...Array(deal.BOXES).keys()];
  const sum = left.reduce((total, slot) => total + deal.PRIZE_CENTS[slot], 0);
  const opened = seat ? deal.opened(seat) : 0;
  const offerAt = [3, 5, 6].find((n) => n >= opened)!;
  const pct = deal.offerPct(offerAt)!;
  return (
    <Paper over="THE ODDS" name={`1 in ${left.length} each.`} onClose={onClose}>
      <ul>
        <Line name="Average prize left" value={usd(sum / left.length)} />
        <Line
          name={opened === offerAt ? "Current offer" : `Offer after ${offerAt} boxes`}
          value={`${pct}% = ${usd(Math.floor((pct * sum) / (100 * left.length)))}`}
        />
        <Line name="USDC in the vault" value={vaultUsdc ?? "-"} />
      </ul>
      <div className="small">
        Your box is worth {usd(deal.PRIZE_CENTS.reduce<number>((a, b) => a + b, 0) / deal.BOXES)} on average against a{" "}
        {usd(deal.ENTRY_CENTS)} entry, so the house edge is at least 5%. Every offer is at most 95% of the average prize
        left, and playing on is worth exactly that average, so taking any deal only raises the edge.
      </div>
    </Paper>
  );
}
