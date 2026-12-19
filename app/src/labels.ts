import * as deal from "../../client/deal.ts";

export const usd = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;
/** A prize slot's asset and value on this round's board. */
export const prizeLabel = (slot: number, board: number[]) => `${usd(deal.PRIZE_CENTS[slot])} of ${deal.ASSETS[board[slot]]}`;
export const payoutLabel = (p: deal.Payout, board: number[]) =>
  p.kind === "Usdc" ? `${usd(deal.payoutCents(p))} of USDC` : prizeLabel(p.slot, board);
