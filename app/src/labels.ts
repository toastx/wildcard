import * as deal from "../../client/deal.ts";

export const usd = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;
/** A gain or a loss against the entry, marked by shape as well as sign. */
export const onYourFive = (cents: number) => `${cents < 0 ? "▼ -" : "▲ +"}${usd(Math.abs(cents))} ON YOUR $5`;
export const boxNo = (i: number) => String(i + 1).padStart(2, "0");
export const beatsEntry = (slot: number) => deal.PRIZE_CENTS[slot] > deal.ENTRY_CENTS;

/** Display name and pixel monogram of each asset, in the order of `deal.ASSETS`. */
export const ASSET_LABELS = [
  { name: "NVIDIA", abbr: "NV" },
  { name: "Apple", abbr: "AP" },
  { name: "Tesla", abbr: "TS" },
  { name: "Bitcoin", abbr: "BT" },
  { name: "Ether", abbr: "ET" },
  { name: "Solana", abbr: "SO" },
  { name: "Gold", abbr: "AU" },
  { name: "USDC", abbr: "US" },
];

/** What a prize slot holds on this round's board. Assets are unknown until the board is drawn. */
export function prize(slot: number, board?: number[]) {
  const label = board && ASSET_LABELS[board[slot]];
  return { name: label?.name ?? "Drawn at the start", abbr: label?.abbr ?? "?", value: usd(deal.PRIZE_CENTS[slot]) };
}

export function payoutLabel(p: deal.Payout, board: number[]) {
  if (p.kind === "Usdc") return `${usd(deal.payoutCents(p))} USDC`;
  const { name, value } = prize(p.slot, board);
  return `${name} ${value}`;
}

/** What the Banker says before his offer, given the box just opened. */
export function bankerLines(seat: deal.Seat, box?: number): [string, string] {
  const left = deal.remaining(seat);
  const name = (slot: number) => prize(slot, seat.board).name;
  if (deal.opened(seat) === deal.FINAL_OPENED) {
    return [`Only ${name(left[0])} and ${name(left[1])} left. And whatever’s in yours.`, "Final offer. I don’t say that twice."];
  }
  const gone = box === undefined ? seat.boxes.find((s) => s !== deal.HIDDEN)! : seat.boxes[box];
  const big = left.filter(beatsEntry).length;
  return [
    `${name(gone)}. Gone. ${beatsEntry(gone) ? "Rough hand, kid." : "A small one — lucky you."}`,
    big > 1
      ? `${big === 2 ? "Two" : "Three"} big ones still out there. I don’t like it. Here’s my number:`
      : "I’m a reasonable man. Mostly.",
  ];
}
