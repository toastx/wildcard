// The Wildcard table: draws one scene of a round. It sends nothing itself,
// so demo.tsx can run the same screens on a made-up round.
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { PublicKey } from "@solana/web3.js";
import * as deal from "../../client/deal.ts";
import { lean, still, useHits, useStage } from "./juice.ts";
import { play, setSound, soundOn, type Effect } from "./sound.ts";
import { bankerLines, beatsEntry, boxNo, onYourFive, prize, usd } from "./labels.ts";
import { BUBBLES_MS, calls, dealt, finalTwo, next, OFFER_MS, rest, start, type Beat, type Scene } from "./scene.ts";

const TILT = [-2, 4, 0, -3, -1, -1, 3, 2];
const SEGMENTS = ["#4EA86A", "#65AA64", "#7DAB5D", "#94AD57", "#ACAE50", "#C3B04A", "#DBB143", "#F2B33D", "#ECA43D", "#E6943E", "#E0853E", "#DB753E", "#D5663E", "#CF563F", "#C9473F"];
const vars = (v: Record<`--${string}`, string | number>) => v as CSSProperties;
const slots = [...Array(deal.BOXES).keys()];
/** Colors a prize by whether it is worth more than the $5 paid. */
const worth = (slot: number) => (beatsEntry(slot) ? "high" : "low");

// ---------------------------------------------------------------------------
// Small pieces

/** Text whose letters hop in one by one, again each time it changes. */
function Hop({ children }: { children: string }) {
  let i = 0;
  return (
    <span key={children} className="hop">
      <span className="sr">{children}</span>
      {children.split(" ").map((word, w) => (
        <span key={w} aria-hidden="true">
          {[...(w ? ` ${word}` : word)].map((letter) => (
            <b key={i} style={vars({ "--i": i++ })}>
              {letter}
            </b>
          ))}
        </span>
      ))}
    </span>
  );
}

const Monogram = ({ children }: { children: string }) => (
  <span className="lg" aria-hidden="true">
    {children}
  </span>
);

export const Mug = ({ size }: { size: number }) => (
  <svg className="mug" width={size} height={size} viewBox="0 0 13 13" shapeRendering="crispEdges" aria-hidden="true">
    <path d="M3 2H10V10H3ZM2 9H11V13H2Z" fill="#1E2626" />
    <path className="eye" d="M4 5H5V6H4ZM8 5H9V6H8Z" fill="#F2EAD7" />
    <path d="M5 11H8V13H5Z" fill="#C9473F" />
  </svg>
);

export const Clip = () => (
  <svg className="clip" width="18" height="40" viewBox="0 0 9 20" shapeRendering="crispEdges" aria-hidden="true">
    <path d="M2 0H7V1H8V15H7V16H6V3H5V2H4V14H5V15H6V16H3V15H2Z" fill="#8E969A" />
    <path d="M3 1H6V2H3ZM1 2H2V17H1ZM2 17H7V18H2ZM7 16H8V17H7Z" fill="#5B6266" />
  </svg>
);

const Bolt = ({ className, width, height }: { className: string; width: number; height: number }) => (
  <svg width={width} height={height} viewBox="0 0 8 11" shapeRendering="crispEdges" aria-hidden="true">
    <path className={className} d="M5 0H2L0 6H3L2 11L8 4H5Z" />
  </svg>
);

/**
 * Offers left. The phone chat counts the offer on the table as a lit bolt, and
 * spends bolts from the left.
 */
const Bolts = ({ left, inChat = false }: { left: number; inChat?: boolean }) => (
  <div className={`lcd ${inChat ? "phone" : "bolts"}`} role="img" aria-label={inChat ? `Offers left after this one: ${left}` : `Offers left: ${left}`}>
    <span className={inChat ? "" : "desk"}>OFFERS LEFT</span>
    <span className="bolts-row">
      {[0, 1, 2].map((i) => {
        const on = inChat ? i >= 2 - left : i < left;
        return <Bolt key={i} className={on ? "bolt on" : i === left ? "bolt next" : "bolt"} width={inChat ? 14 : 16} height={inChat ? 20 : 22} />;
      })}
    </span>
  </div>
);

interface RoomProps {
  /** Class names for the stage: the beat, and how the call is being looked at. */
  beat: string;
  duel?: boolean;
  lcd: ReactNode;
  /** Over another room, which has the sound switch already. */
  popup?: boolean;
  /** Opens how to play. */
  onHelp?: () => void;
  children: ReactNode;
}

/** The card room around every screen: lamp, header, and the stage it all sits on. */
export function Room({ beat, duel, lcd, popup, onHelp, children }: RoomProps) {
  return (
    <div className="room" onPointerMove={lean}>
      <div className="haze" aria-hidden="true" />
      <div className={`stage ${beat} ${duel ? "duel" : ""}`}>
        <div className="lamp" aria-hidden="true">
          <i />
        </div>
        <div className="bulb" aria-hidden="true" />
        <div className="column">
          <header className="top">
            <span className="emblem" aria-hidden="true" />
            <h1 className="px sh3">Wildcard</h1>
            {lcd}
            {!popup && <Music />}
            {onHelp && (
              <button className="lcd info" aria-label="How to play" title="How to play" onClick={onHelp}>
                i
              </button>
            )}
          </header>
          <div className="columns">{children}</div>
        </div>
      </div>
    </div>
  );
}

/** Turns every sound on or off. */
function Music() {
  const [on, setOn] = useState(soundOn);
  const flip = () => {
    setSound(!on);
    setOn(!on);
  };
  return (
    <button className="lcd music" aria-pressed={on} onClick={flip}>
      ♪ {on ? "ON" : "OFF"}
    </button>
  );
}

// ---------------------------------------------------------------------------
// The board

interface BoardProps {
  round: number;
  /** Boxes opened so far and what they held. Absent before the round starts. */
  seat?: deal.Seat;
  mine?: number;
  /** The box being opened. */
  live?: number;
  beat?: Beat;
  can: (box: number) => boolean;
  onBox: (box: number) => void;
  /** Sets the call aside to look at the board. */
  onLook?: () => void;
  head: string;
  sub: string;
  lcd: string;
  /** Buttons in place of the footer. */
  children?: ReactNode;
}

function Board({ round, seat, mine, live, beat = "board", can, onBox, onLook, head, sub, lcd, children }: BoardProps) {
  return (
    <div className="hand">
      <main className="pn board-panel">
        <div className="px strip">
          <span>ROUND {String(round).padStart(2, "0")}</span>
          <span>$5 ENTRY</span>
        </div>
        <div className="felt">
          <div className="heading">
            <div>
              <div className="px sh3 big">
                <Hop>{head}</Hop>
              </div>
              <div className="sub" role="status">
                {sub}
              </div>
            </div>
            <div className="lcd">
              <Hop>{lcd}</Hop>
            </div>
          </div>
          <div className="grid">
            {slots.map((i) => {
              const slot = seat?.boxes[i] ?? deal.HIDDEN;
              const face = slot !== deal.HIDDEN ? prize(slot, seat!.board) : undefined;
              const yours = i === mine;
              const label = yours ? `Your box, number ${i + 1}` : face ? `Box ${i + 1}: ${face.name}, ${face.value}` : `${seat ? "Open" : "Pick"} box ${i + 1}`;
              return (
                <button
                  key={i}
                  className={`cl ${yours ? "mine" : ""} ${can(i) ? "can" : ""} ${i === live ? "live" : ""}`}
                  disabled={!can(i)}
                  onClick={() => onBox(i)}
                  aria-label={label}
                >
                  <span className="no">{boxNo(i)}</span>
                  <span className="holder" style={vars({ "--i": i })}>
                    {yours ? (
                      <span className="card gold">{i + 1}</span>
                    ) : face ? (
                      <span key="face" className="card face" style={vars({ "--tilt": `${TILT[i]}deg` })}>
                        <Monogram>{face.abbr}</Monogram>
                        <span className="fn">{face.name}</span>
                      </span>
                    ) : (
                      <span key="back" className="card back" style={vars({ "--tilt": `${TILT[i]}deg` })}>
                        {i + 1}
                      </span>
                    )}
                  </span>
                  <span className="cap">
                    {yours ? (
                      <span className="px yours">YOUR BOX</span>
                    ) : face ? (
                      <>
                        <s>{face.value}</s>
                        <span className={`tg ${beatsEntry(slot) ? "ouch" : ""}`}>{beatsEntry(slot) ? "OUCH" : "PHEW"}</span>
                      </>
                    ) : (
                      <span className="px">SEALED</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {children || (
          <div className="foot">
            <span>Your box is locked in until the end.</span>
            <span className="px">{seat ? deal.opened(seat) : 0} / 8 OPENED</span>
          </div>
        )}
      </main>
      <button className="lock" disabled={!onLook} onClick={onLook}>
        <span className="px">
          BOARD LOCKED · ON A CALL
          <small>CLICK TO LOOK</small>
        </span>
      </button>
      {beat === "ring" && (
        <div className="lcd phone-rings" role="status">
          <span aria-hidden="true">☎</span> THE PHONE IS RINGING
        </div>
      )}
    </div>
  );
}

interface SheetProps extends Pick<TableProps, "name" | "onRename"> {
  seat?: deal.Seat;
  declined: number[];
  hidden?: boolean;
  /** The assets are landing on the sheet right now. */
  landing?: boolean;
  onOdds: () => void;
}

/** What the player put their name to, and the name. Clicking it signs another. */
const Signed = ({ name, onRename }: Pick<TableProps, "name" | "onRename">) => (
  <>
    <div className="terms">
      <div className="px">YOU SIGNED THIS</div>
      <ol>
        <li>The Banker always collects.</li>
        <li>No refunds. No mercy. No witnesses.</li>
        <li>What you leave in the box is lost forever.</li>
        <li>The house never forgets a name.</li>
      </ol>
    </div>
    <div className="signed">
      <span className="px">SIGNED</span>
      <button aria-label={`Signed ${name}. Change your name`} onClick={onRename}>
        {name}
      </button>
    </div>
  </>
);

function Sheet({ seat, declined, hidden, landing, onOdds, ...signer }: SheetProps) {
  const left = seat ? deal.remaining(seat) : slots;
  return (
    <aside className="paper" inert={hidden}>
      <Clip />
      <div className="head">
        <div className="px name">What’s still in.</div>
        <span className="px count">{left.length} IN PLAY</span>
      </div>
      <ul>
        {slots.map((slot) => {
          const { name, abbr, value } = prize(slot, seat?.board);
          return left.includes(slot) ? (
            <li key={slot} className={`row ${worth(slot)}`} style={vars({ "--i": slot })}>
              {landing && (
                <span className="old" aria-hidden="true">
                  <Monogram>{prize(slot).abbr}</Monogram>
                  {prize(slot).name}
                </span>
              )}
              <Monogram>{abbr}</Monogram>
              <span className="nm">{name}</span>
              <span className="val">{value}</span>
            </li>
          ) : (
            <li key={slot} className="row gone">
              <Monogram>{abbr}</Monogram>
              <span className="nm">
                <s>{name}</s>
              </span>
              <span className="out">OUT</span>
              <span className="val">
                <s>{value}</s>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="small">
        <button className="link" onClick={onOdds}>
          Odds
        </button>
        {declined.length > 0 && (
          <>
            <br />
            Last offer {usd(declined.at(-1)!)} · no deal
          </>
        )}
      </div>
      <Signed {...signer} />
    </aside>
  );
}

// ---------------------------------------------------------------------------
// A round in play

/** Before a round: picking a box and paying, at the table the round is then played on. */
export interface Lobby {
  round: number;
  mine?: number;
  can: (box: number) => boolean;
  onPick: (box: number) => void;
  head: string;
  sub: string;
  acts: ReactNode;
}

/** The seat at a table with no round on it. */
export const EMPTY: deal.Seat = {
  player: PublicKey.default,
  operator: PublicKey.default,
  round: 0,
  playerBox: 0,
  boxes: slots.map(() => deal.HIDDEN),
  board: slots.map(() => deal.HIDDEN),
  phase: { kind: "Choose" },
};

export interface TableProps {
  /** The name the player signs with. */
  name: string;
  onRename: () => void;
  onHelp: () => void;
  /** The cards are on the table already, so they are not dealt in. */
  laid?: boolean;
  lobby?: Lobby;
  /** The seat as the chain has it, or `EMPTY`. */
  seat: deal.Seat;
  /** The box asked for and not drawn yet. */
  asked?: number;
  /** A transaction is on its way. */
  busy: boolean;
  paid: boolean;
  onOpen: (box: number) => void;
  onAnswer: (deal: boolean) => void;
  onAgain: () => void;
  onRounds: () => void;
  onOdds: () => void;
  /** Ask for the draw again, once it is late. */
  onRetry?: () => void;
  /** Send the winnings again, once that has failed. */
  onResend?: () => void;
  onCollect: () => void;
}

/** Steps through the scenes, each for as long as it holds. */
function useScene(live: deal.Seat, asked?: number): Scene {
  const [scene, setScene] = useState(() => rest(live));
  // Set while rendering, so the cards on the table never see a frame between.
  if (!dealt(scene.seat) && dealt(live)) setScene(start(live));
  useEffect(() => {
    const step = next(scene, live, asked);
    if (!step) return;
    const id = setTimeout(setScene, still() ? 0 : step[0], step[1]);
    return () => clearTimeout(id);
  }, [scene, live, asked]);
  return scene;
}

/** Offers turned down this round. The chain does not keep them, so this tab does. */
function useDeclined(seat: deal.Seat) {
  const key = `deal.declined.${seat.player.toBase58()}.${seat.round}`;
  const [declined, setDeclined] = useState<number[]>(() => JSON.parse(sessionStorage.getItem(key) ?? "[]"));
  const offer = deal.offerCents(seat);
  const refused = seat.phase.kind === "Choose" || seat.phase.kind === "Revealing";
  useEffect(() => {
    if (!refused || offer === undefined || declined.includes(offer)) return;
    const all = [...declined, offer];
    sessionStorage.setItem(key, JSON.stringify(all));
    setDeclined(all);
  }, [refused, offer]);
  return declined;
}

/** Keep one mounted from picking a box to the result, and remount it to deal new cards. */
export function Table(props: TableProps) {
  const { lobby, seat: live, asked, busy, onOpen, onRetry } = props;
  const phone = useStage();
  const scene = useScene(live, asked);
  const declined = useDeclined(live);
  const { seat, box } = scene;
  const beat = lobby ? "board" : scene.beat;
  useHits(beat);
  /** The call last set aside, by boxes opened, and whether it still is. */
  const [look, setLook] = useState<{ call: number; on: boolean }>();

  const opened = deal.opened(seat);
  const over = beat === "won" || beat === "left";
  const duel = over || ["final", "moving", "shaking", "reveal"].includes(beat);
  // Only for the screen it opens on. The final two are dealt when a round gets there.
  const [opensOn] = useState(duel);
  const laid = props.laid && duel === opensOn;
  const looked = beat === "call" && look?.call === opened;
  const looking = looked && look.on;
  const onLook = beat === "call" && !looking ? () => setLook({ call: opened, on: true }) : undefined;
  // The Banker comes in with his call, and again each time the player looks away and back.
  useEffect(() => {
    const ids = sounds(scene, beat, looked).map(([effect, ms]) => setTimeout(play, ms, effect));
    return () => ids.forEach(clearTimeout);
  }, [beat, looking]);
  const toCall = [3, 5, 6].find((n) => n > opened)! - opened;

  const retry = onRetry && (beat === "opening" || beat === "shaking") && (
    <div className="acts">
      <div>
        <button className="btn red" onClick={onRetry}>
          TRY AGAIN
        </button>
      </div>
      <p>This box is taking longer than usual.</p>
    </div>
  );

  const onCall = beat === "ring" || beat === "call" || beat === "sold";
  const screen = { ...props, scene };
  const alone = phone && over;
  const finalLcd = beat === "final" ? "FINAL CHOICE" : over ? "ROUND OVER" : "NO GOING BACK";
  return (
    <Room
      duel={duel}
      onHelp={props.onHelp}
      beat={`${looking ? "look" : looked ? `${beat} returned` : beat} ${laid ? "laid" : ""}`}
      lcd={duel ? <div className="lcd"><Hop>{finalLcd}</Hop></div> : <Bolts left={3 - calls(scene)} />}
    >
      {lobby ? (
        <Board round={lobby.round} seat={dealt(seat) ? seat : undefined} mine={lobby.mine} can={lobby.can} onBox={(i) => {
            play("click");
            lobby.onPick(i);
          }} head={lobby.head} sub={lobby.sub} lcd="☎ 3 TO NEXT CALL">
          {lobby.acts}
        </Board>
      ) : alone ? (
        <PhoneResult {...screen} />
      ) : duel ? (
        <FinalTwo scene={scene} busy={busy} onOpen={onOpen}>
          {retry}
        </FinalTwo>
      ) : (
        <Board
          round={seat.round}
          seat={seat}
          mine={scene.mine}
          live={box}
          beat={beat}
          can={(i) => beat === "board" && !busy && i !== scene.mine && seat.boxes[i] === deal.HIDDEN}
          onBox={onOpen}
          onLook={onLook}
          head={beat === "board" || beat === "stock" ? "OPEN A BOX" : onCall ? "ON A CALL" : "OPENING…"}
          sub={looking ? "The Banker is holding. Take your look." : opened === 5 && beat === "board" ? "Last box before his final offer." : `Pick a sealed box. Box ${boxNo(scene.mine)} stays yours.`}
          lcd={onCall ? "☎ ON THE LINE" : beat === "board" || toCall > 1 ? `☎ ${toCall} TO NEXT CALL` : "☎ CALL INCOMING"}
        >
          {looking ? (
            <div className="acts">
              <div>
                <button className="btn" autoFocus onClick={() => setLook({ call: opened, on: false })}>
                  ☎ RETURN TO CALL
                </button>
              </div>
            </div>
          ) : (
            retry
          )}
        </Board>
      )}
      {!alone && (
        <div className="dock">
          {duel ? (
            <FinalSheet scene={scene} declined={declined} name={props.name} onRename={props.onRename} />
          ) : (
            <Sheet name={props.name} onRename={props.onRename} seat={seat} declined={declined} hidden={(beat === "call" && !looking) || beat === "sold"} landing={beat === "stock"} onOdds={props.onOdds} />
          )}
          {over && <Result {...screen} />}
          {!lobby && <Chat {...screen} declined={declined} onLook={onLook} />}
        </div>
      )}
    </Room>
  );
}

type Screen = TableProps & { scene: Scene };

// ---------------------------------------------------------------------------
// The Banker's call

function Chat({ scene, declined, busy, onAnswer, onLook, ...rest }: Screen & { declined: number[]; onLook?: () => void }) {
  const answer = (take: boolean) => {
    play(take ? "deal" : "nodeal");
    onAnswer(take);
  };
  const { beat, seat, box, mine } = scene;
  const offer = deal.offerCents(seat);
  if (offer === undefined) return null;
  const sold = beat === "sold";
  const call = [3, 5, 6].indexOf(deal.opened(seat)) + 1;
  const last = declined.filter((cents) => cents !== offer).at(-1);
  const left = deal.remaining(seat);
  const [first, second] = bankerLines(seat, box === mine ? undefined : box);
  // 15 segments from $0.25 to $15.
  const lit = SEGMENTS.filter((_, i) => 25 + (i * 1475) / 14 <= offer).length;
  return (
    <section className="chat" inert={!onLook && !sold} aria-label="The Banker’s call" style={vars({ "--offer": `${OFFER_MS}ms` })}>
      <div className="who">
        <Mug size={44} />
        <div>
          <h2 className="px sh3">The Banker</h2>
          On the line · call {call} of 3
        </div>
        <span className="px">BOX {boxNo(mine)}</span>
      </div>
      {sold ? (
        <>
          <div className="sold-body">
            <div className="px done">DEAL</div>
            <div className="px sh3 soldprice">SOLD · {usd(offer)}</div>
            <p>Box {boxNo(mine)} stays sealed. You will never know what was inside.</p>
          </div>
          <Sending {...rest} />
          <Again {...rest} />
        </>
      ) : (
        <>
          <Bolts left={3 - call} inChat />
          {last !== undefined && <div className="phone said">You said no deal to {usd(last)}.</div>}
          <span className="bb" style={vars({ "--at": `${BUBBLES_MS[0]}ms` })}>
            {first}
          </span>
          <span className="bb me" style={vars({ "--at": `${BUBBLES_MS[1]}ms` })}>
            Just say a number.
          </span>
          <span className="bb" style={vars({ "--at": `${BUBBLES_MS[2]}ms` })}>
            {second}
          </span>
          <div className="offer">
            <div className="px corner">
              <span>OFFER {boxNo(call - 1)}</span>
              <span className={`profit ${offer < deal.ENTRY_CENTS ? "down" : ""}`}>{onYourFive(offer - deal.ENTRY_CENTS)}</span>
            </div>
            <div className="px price">
              <Hop>{usd(offer)}</Hop>
            </div>
          </div>
          <div className="sits" role="img" aria-label={`Offer ${usd(offer)} on a scale from $0.25 to $15, your $5 marked`}>
            <div className="px">
              <span>WHERE IT SITS</span>
              <span style={{ color: "var(--gold)" }}>{usd(offer)}</span>
            </div>
            <div className="segs">
              {SEGMENTS.map((color, i) => (
                <span key={color} className="seg">
                  {i < lit && <i style={vars({ "--i": i, "--c": color })} />}
                </span>
              ))}
              <span className="notch" />
            </div>
            <div className="px ends">
              <span>$0.25</span>
              <span style={{ color: "var(--cream)" }}>▲ YOUR $5</span>
              <span>$15</span>
            </div>
          </div>
          <Stickers left={left} board={seat.board} monograms />
          <div className="bb phone typing" role="img" aria-label="The Banker is typing" style={vars({ "--at": "calc(var(--offer) - .3s)" })}>
            {[0, 1, 2].map((i) => (
              <i key={i} style={vars({ "--i": i })} />
            ))}
          </div>
          <div className="pinned">
            <button className="btn" disabled={busy} onClick={() => answer(true)}>
              DEAL · TAKE {usd(offer)}
            </button>
            <button className="btn red" disabled={busy} onClick={() => answer(false)}>
              NO DEAL · KEEP BOX {boxNo(mine)}
            </button>
            <button className="link phone look-link" onClick={onLook}>
              LOOK AT THE BOARD
            </button>
          </div>
        </>
      )}
    </section>
  );
}

const short = (value: string) => value.replace(".00", "");

/** Phone only: what is still in play. */
function Stickers({ left, board, monograms }: { left: number[]; board: number[]; monograms?: boolean }) {
  const all = left.map((slot) => ({ slot, ...prize(slot, board) }));
  return (
    <div className="phone stickers" role="img" aria-label={`Still in play: ${all.map((p) => `${p.name} ${short(p.value)}`).join(", ")}`}>
      {all.map(({ slot, abbr, value }, i) => (
        <span key={slot} className={`stk ${beatsEntry(slot) ? "high" : ""}`} style={vars({ "--i": i })}>
          {monograms ? <Monogram>{abbr}</Monogram> : `${abbr} `}
          {short(value)}
        </span>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Keep or swap

/** The sounds a beat makes, each with when it starts in ms. A prize that beats the $5 going is an ouch. */
function sounds(scene: Scene, beat: Beat, looked: boolean): [Effect, number][] {
  // The gunshots land with the slams, the first of which hits 170ms in.
  if (beat === "stock") return [["entry", 170]];
  if (beat === "ring") return [["call", 0]];
  // Back from a look at the board, the call is as it was left, so only the Banker comes back in.
  if (beat === "call" && looked) return [["banker", 0]];
  if (beat === "call") return [["banker", 0], ...BUBBLES_MS.map((ms): [Effect, number] => ["chat", ms]), ["offer", OFFER_MS]];
  if (beat === "land") return [[beatsEntry(scene.seat.boxes[scene.box!]) ? "lose" : "win", 0]];
  if (beat === "reveal") return [[outcome(scene).good ? "win" : "lose", 0]];
  return [];
}

/** Once drawn: what the player won, what they left, and how it compares. */
function outcome(scene: Scene) {
  const { seat, mine } = scene;
  const { other, pair } = finalTwo(scene);
  const box = scene.box!;
  const won = seat.boxes[box];
  const left = pair.find((slot) => slot !== won)!;
  const good = won < left;
  const profit = deal.PRIZE_CENTS[won] - deal.ENTRY_CENTS;
  return {
    box,
    leftBox: box === mine ? other : mine,
    won: prize(won, seat.board),
    left: prize(left, seat.board),
    swapped: box !== mine,
    good,
    profit,
    head: good && profit > 0 ? "YOU WON BIG." : "YOU WON.",
    quip: good ? `Good ${box === mine ? "call" : "swap"}. The Banker hates that.` : "Ouch. The big one was right there.",
  };
}

function FinalTwo({ scene, busy, onOpen, children }: { scene: Scene; busy: boolean; onOpen: (box: number) => void; children?: ReactNode }) {
  const { beat, seat, box, mine } = scene;
  const { other, pair } = finalTwo(scene);
  const [high, low] = pair.map((slot) => prize(slot, seat.board).value);
  const swapped = box !== undefined && beat !== "final" && box !== mine;
  const drawn = beat === "reveal" || beat === "won" || beat === "left";
  const result = drawn ? outcome(scene) : undefined;
  const over = beat === "won" || beat === "left";

  const [head, sub] =
    beat === "final"
      ? ["KEEP OR SWAP?", `Two boxes left. Keep box ${boxNo(mine)}, or swap it for box ${boxNo(other)}.`]
      : beat === "moving"
        ? swapped
          ? ["SWAPPING…", `Box ${boxNo(other)} is yours now.`]
          : ["LOCKED IN.", `You kept box ${boxNo(mine)}.`]
        : over
          ? [result!.head, `${result!.won.name} · ${result!.won.value} is yours.`]
          : [`OPENING BOX ${boxNo(box!)}`, "Here it comes…"];

  const card = (i: number) => {
    const pick = beat !== "final" && i === box;
    const move = beat === "moving" ? (swapped ? (i === mine ? "over" : "under") : pick ? "locked" : "") : beat === "shaking" ? (pick ? "rumble" : "dim") : "";
    const faded = !pick && (beat === "reveal" || beat === "won") ? "dim" : "";
    const flip = pick ? drawn : beat === "left";
    const face = result && (pick ? result.won : result.left);
    const [tag, style] =
      beat === "final"
        ? i === mine
          ? ["YOUR BOX", ""]
          : ["THE OTHER ONE", "dark"]
        : pick
          ? [over ? "YOU WON" : "YOUR PICK", ""]
          : ["LEFT BEHIND", "faded"];
    const shift = swapped ? (i === mine ? 1 : -1) : 0;
    return (
      <div key={i} className={`slot ${pick ? "pick" : "other"} ${move} ${faded}`} style={vars({ "--shift": shift })}>
        <div className="dealt">
          <div className={`cd ${flip ? "flip" : ""}`}>
            <div className={`sd ${i === mine ? "yellow" : "red"}`}>
              <span className="px over">BOX</span>
              <span className="px digits">{boxNo(i)}</span>
            </div>
            <div className="sd front">
              {flip && face && (
                <>
                  <Monogram>{face.abbr}</Monogram>
                  <span className="asset">{face.name}</span>
                  <span className="px worth">{face.value}</span>
                </>
              )}
            </div>
          </div>
        </div>
        <span key={tag} className={`tag ${style}`}>
          {tag}
        </span>
      </div>
    );
  };

  return (
    <div className="hand">
      <main className="pn">
        <div className="px strip">
          <span>ROUND {String(seat.round).padStart(2, "0")}</span>
          <span>NO MORE OFFERS</span>
        </div>
        <div className="headline">
          <div>
            <div className="px sh3 big">
              <Hop>{head}</Hop>
            </div>
            <div className="sub" role="status">
              {beat === "final" ? (
                <>
                  <span className="desk">{sub}</span>
                  <span className="phone" style={{ textWrap: "pretty" }}>
                    Two boxes left. One holds {high}, the other {low}.
                  </span>
                </>
              ) : (
                sub
              )}
            </div>
          </div>
          {beat === "final" && (
            <div className="lastword">
              <span className="bb">Last chance to switch, kid. I won’t judge. Much.</span>
              <Mug size={34} />
            </div>
          )}
        </div>
        <div className="slots">
          {card(mine)}
          {card(other)}
        </div>
        {beat === "final" && (
          <>
            <Stickers left={pair} board={seat.board} />
            <div className="acts">
              <div>
                <button className="btn" disabled={busy} onClick={() => onOpen(mine)}>
                  KEEP BOX {boxNo(mine)}
                </button>
                <button className="btn red" disabled={busy} onClick={() => onOpen(other)}>
                  SWAP FOR BOX {boxNo(other)}
                </button>
              </div>
              <p>
                <span className="desk">
                  One holds {high}, the other {low}.{" "}
                </span>
                Once you pick, there’s no going back.
              </p>
            </div>
          </>
        )}
        {children}
      </main>
    </div>
  );
}

function FinalSheet({ scene, declined, ...signer }: Pick<TableProps, "name" | "onRename"> & { scene: Scene; declined: number[] }) {
  const { pair } = finalTwo(scene);
  return (
    <aside className="paper" inert={scene.beat === "won" || scene.beat === "left"}>
      <div className="head">
        <div className="px name">The final two.</div>
      </div>
      <ul>
        {pair.map((slot) => {
          const { name, abbr, value } = prize(slot, scene.seat.board);
          return (
            <li key={slot} className={`row ${worth(slot)}`}>
              <Monogram>{abbr}</Monogram>
              <span className="nm">{name}</span>
              <span className="val">{value}</span>
            </li>
          );
        })}
      </ul>
      <div className="small">
        One of them is already in box {boxNo(scene.mine)}.
        {declined.length > 0 && (
          <>
            <br />
            Offers turned down: {declined.map(usd).join(" · ")}
          </>
        )}
      </div>
      <Signed {...signer} />
    </aside>
  );
}

// ---------------------------------------------------------------------------
// The result

type Payment = Pick<TableProps, "paid" | "onResend" | "onCollect" | "onRounds" | "onAgain" | "busy">;

function Sending({ paid, onResend, onCollect, onRounds }: Omit<Payment, "onAgain" | "busy">) {
  return (
    <div className={`block sending ${paid ? "sent" : ""}`} role="status">
      <div key={String(paid)} className="px label">
        {paid ? "✓ SENT TO YOUR WALLET" : "SENDING YOUR WINNINGS…"}
      </div>
      {!paid && (
        <div className="meter">
          <i />
        </div>
      )}
      <p className={paid || onResend ? "" : "late"} style={paid ? undefined : { marginTop: 6 }}>
        {onResend ? (
          <>
            That didn’t go through.{" "}
            <button className="link" onClick={onResend}>
              Send it again
            </button>
            .
          </>
        ) : (
          <>
            Not showing up{paid ? "" : " in a minute"}?{" "}
            {/* A paid round cannot be collected twice, so then this shows its receipt. */}
            <button className="link" onClick={paid ? onRounds : onCollect}>
              Collect it here
            </button>
            .
          </>
        )}
      </p>
    </div>
  );
}

const Again = ({ paid, onAgain, onRounds }: Pick<Payment, "paid" | "onAgain" | "onRounds">) => (
  <div className="pinned">
    <button className="btn" disabled={!paid} onClick={onAgain}>
      PLAY AGAIN · $5
    </button>
    <button className="link rounds-link" onClick={onRounds}>
      MY ROUNDS →
    </button>
  </div>
);

const Verdict = ({ name, value, good, quip }: { name: string; value: string; good: boolean; quip: string }) => (
  <div className="verdict">
    <b>{name}</b> · <span className="px">{value}</span>
    <div className={good ? "good" : ""}>{quip}</div>
  </div>
);

function Result({ scene, ...rest }: Screen) {
  const { box, leftBox, won, left, good, profit, quip } = outcome(scene);
  return (
    <section className="res" aria-label="Your result">
      <div className="px label good">YOU WON · BOX {boxNo(box)}</div>
      <div className="prize">
        <Monogram>{won.abbr}</Monogram>
        <div>
          <div className="asset">{won.name}</div>
          <div className="px sh3 worth">
            <Hop>{won.value}</Hop>
          </div>
        </div>
      </div>
      <div className={`px profit ${profit < 0 ? "down" : ""}`}>{onYourFive(profit)}</div>
      <div className="block">
        <div className="px label">THE ONE YOU LEFT · BOX {boxNo(leftBox)}</div>
        {scene.beat === "left" ? <Verdict {...left} good={good} quip={quip} /> : <div className="px waiting">Turning it over…</div>}
      </div>
      <Sending {...rest} />
      <Again {...rest} />
    </section>
  );
}

function PhoneResult({ scene, ...rest }: Screen) {
  const { box, leftBox, won, left, swapped, good, profit, quip, head } = outcome(scene);
  const shown = scene.beat === "left";
  return (
    <main className="presult">
      <div>
        <div className="px label good">
          YOU {swapped ? "SWAPPED" : "KEPT IT"} · BOX {boxNo(box)}
        </div>
        <div className="px big">
          <Hop>{head}</Hop>
        </div>
      </div>
      <div className="pcard huge px">
        <Monogram>{won.abbr}</Monogram>
        <span className="asset">{won.name}</span>
        {won.value}
      </div>
      <div className={`px profit ${profit < 0 ? "down" : ""}`}>{onYourFive(profit)}</div>
      <div className="leftbox">
        <div className={`pcard px slot-left ${shown ? "" : "sealed"}`}>{shown ? left.abbr : boxNo(leftBox)}</div>
        <div>
          <div className="px label">THE ONE YOU LEFT · BOX {boxNo(leftBox)}</div>
          {shown ? <Verdict {...left} good={good} quip={quip} /> : <div className="px waiting">Turning it over…</div>}
        </div>
      </div>
      <Sending {...rest} />
      <Again {...rest} />
    </main>
  );
}
