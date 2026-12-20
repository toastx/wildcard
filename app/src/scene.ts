// What the table is acting out. The chain can be several steps ahead, or
// behind: each beat says how long it holds, or what it waits for.
import * as deal from "../../client/deal.ts";

export type Beat =
  /** The round's assets slam onto the payout sheet. */
  | "stock"
  /** Pick a box to open. */
  | "board"
  /** A box is asked for and not drawn yet. */
  | "opening"
  /** The card turns edge-on, then its face lands. */
  | "turn"
  | "land"
  | "ring"
  | "call"
  | "sold"
  /** Two boxes left: keep or swap. */
  | "final"
  | "moving"
  | "shaking"
  | "reveal"
  | "won"
  /** The box left behind turns over. */
  | "left";

export interface Scene {
  beat: Beat;
  /** The seat as the table shows it, which may be older than the chain's. */
  seat: deal.Seat;
  /** The box being opened, or the last one that was. */
  box?: number;
  /** The player's box before any swap. A swap renames `seat.playerBox`. */
  mine: number;
}

/** Where a seat sits with nothing left to act out. */
export function rest(seat: deal.Seat, mine = seat.playerBox): Scene {
  const { phase } = seat;
  if (phase.kind === "Offer") return { beat: "call", seat, mine };
  if (phase.kind === "Won" || phase.kind === "Settled") {
    return phase.payout.kind === "Usdc"
      ? { beat: "sold", seat, mine }
      : { beat: "left", seat, mine, box: seat.boxes.indexOf(phase.payout.slot) };
  }
  return { beat: deal.opened(seat) === deal.FINAL_OPENED ? "final" : "board", seat, mine };
}

/** The call in ms from the chat sliding in: the Banker's entry, then his bubbles, then his offer, each given time for its sound. */
export const BUBBLES_MS = [900, 1500, 2100];
export const OFFER_MS = 2700;

/** Whether the round's assets are drawn. Before that a seat is only a table to pick a box at. */
export const dealt = (seat: deal.Seat) => seat.board[0] !== deal.HIDDEN;

/** The first scene once the assets are drawn. A round already under way skips the show. */
export function start(seat: deal.Seat): Scene {
  const scene = rest(seat);
  return scene.beat === "board" && deal.opened(seat) === 0 ? { ...scene, beat: "stock" } : scene;
}

/**
 * The next scene and how many milliseconds the current one holds first, or
 * undefined while it waits for the chain or the player. `asked` is the box
 * requested but not drawn.
 */
export function next(scene: Scene, live: deal.Seat, asked?: number): [ms: number, scene: Scene] | undefined {
  const { beat, seat, box, mine } = scene;
  const to = (ms: number, beat: Beat, more?: Partial<Scene>): [number, Scene] => [ms, { ...scene, beat, ...more }];
  const drawn = box !== undefined && live.boxes[box] !== deal.HIDDEN;
  switch (beat) {
    case "stock":
      return to(2000, "board");
    case "board":
    case "final": {
      const landed = live.boxes.findIndex((slot, i) => slot !== deal.HIDDEN && seat.boxes[i] === deal.HIDDEN);
      const target = landed >= 0 ? landed : asked;
      return target === undefined ? undefined : to(0, beat === "final" ? "moving" : "opening", { box: target });
    }
    case "opening":
      if (drawn) return to(0, "turn");
      return asked === undefined ? [0, rest(seat, mine)] : undefined;
    case "turn":
      return to(400, "land", { seat: live });
    case "land":
      return live.phase.kind === "Offer" ? to(900, "ring") : [450, { ...rest(live, mine), box }];
    case "ring":
      // The Banker's ring is two rings in its first second.
      return to(1500, "call");
    case "call":
      return live.phase.kind === "Offer" ? undefined : [0, { ...rest(live, mine), box }];
    case "moving":
      if (!drawn && asked === undefined) return [0, rest(seat, mine)];
      return to(box === mine ? 500 : 1100, "shaking");
    case "shaking":
      if (drawn) return to(700, "reveal", { seat: live });
      return asked === undefined ? [0, rest(seat, mine)] : undefined;
    case "reveal":
      return to(800, "won");
    case "won":
      return to(1200, "left");
    case "sold":
    case "left":
      return undefined;
  }
}

/** Calls the Banker has made, counting one only once the phone rings. */
export const calls = ({ beat, seat }: Scene) =>
  [3, 5, 6].filter((n) => n <= deal.opened(seat)).length - (beat === "land" && seat.phase.kind === "Offer" ? 1 : 0);

/** The two boxes left at the end, and the two prizes they share. */
export function finalTwo({ seat, box, mine }: Scene) {
  // `box` is the last box opened, so it only names the other box once that box is drawn.
  const sealed = seat.boxes.findIndex((slot, i) => i !== mine && slot === deal.HIDDEN);
  const other = sealed >= 0 ? sealed : box!;
  const known = seat.boxes.filter((_, i) => i !== mine && i !== other);
  return { other, pair: [...Array(deal.BOXES).keys()].filter((slot) => !known.includes(slot)) };
}
