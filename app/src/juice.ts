// The motion CSS cannot do: flying pixels, hits that shake the table, cards
// that lean toward the pointer, and the stage's scale.
import { useEffect, useState, type PointerEvent } from "react";
import { OFFER_MS, type Beat } from "./scene.ts";

export const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const GOLD = ["#FFF3B0", "#FFD75E", "#F2B33D", "#C98A1B"];
const rand = (from: number, to: number) => from + Math.random() * (to - from);

/** Screen pixels to one confetti pixel. */
const PX = 3;

/** A fleck of gold. Places are in confetti pixels, speeds in them per second. */
interface Fleck {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  /** Where its glint is in the run of golds. */
  glint: number;
}
let flecks: Fleck[] = [];
let running = false;

/** Throws one fleck. It falls off the bottom of the screen. Takes screen pixels. */
function toss(x: number, y: number, vx: number, vy: number) {
  const size = Math.random() < 0.25 ? 2 : 1;
  flecks.push({ x: x / PX, y: y / PX, vx: vx / PX, vy: vy / PX, size, glint: rand(0, 4) });
  if (!running) fly();
}

/** Draws every fleck on one small canvas, blown up so its pixels stay square. */
function fly() {
  running = true;
  const canvas = document.createElement("canvas");
  canvas.className = "flecks";
  canvas.width = Math.ceil(innerWidth / PX);
  canvas.height = Math.ceil(innerHeight / PX);
  canvas.style.width = `${canvas.width * PX}px`;
  document.body.append(canvas);
  const ctx = canvas.getContext("2d")!;
  let last = performance.now();
  const frame = (now: number) => {
    const dt = Math.min(0.033, Math.max(0, now - last) / 1000);
    last = now;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const f of flecks) {
      f.glint += 14 * dt;
      f.vy = Math.min(f.vy + (1100 / PX) * dt, 620 / PX);
      f.vx *= 1 - 0.9 * dt;
      f.x += f.vx * dt;
      f.y += f.vy * dt;
      ctx.fillStyle = GOLD[Math.floor(f.glint) % GOLD.length];
      ctx.fillRect(Math.round(f.x), Math.round(f.y), f.size, f.size);
    }
    flecks = flecks.filter((f) => f.y < canvas.height);
    if (flecks.length) return requestAnimationFrame(frame);
    canvas.remove();
    running = false;
  };
  requestAnimationFrame(frame);
}

function burst(at: Element, bits: number) {
  const { left, top, width, height } = at.getBoundingClientRect();
  for (let i = 0; i < bits; i++) {
    const angle = rand(0, 2 * Math.PI);
    const speed = rand(150, 520);
    const [dx, dy] = [Math.cos(angle), Math.sin(angle)];
    toss(left + width * (0.5 + dx / 3), top + height * (0.5 + dy / 3), dx * speed, dy * speed - 220);
  }
}

function rain(over: Element, bits: number) {
  const { left, width } = over.getBoundingClientRect();
  for (let i = 0; i < bits; i++) {
    setTimeout(toss, rand(0, 1400), left + rand(0, width), -20, rand(-60, 60), rand(0, 300));
  }
}

/** A hard knock that rings out over `ms`. Uses `translate` only, so it adds to any `transform`. */
function jolt(el: Element, px: number, ms = 420) {
  const frames: Keyframe[] = [];
  const swings = Math.round(ms / 35);
  for (let i = 0; i <= swings; i++) {
    const amp = px * (1 - i / swings) ** 2 * (i % 2 ? -1 : 1);
    frames.push({ translate: `${amp * 0.6}px ${amp}px` });
  }
  el.animate(frames, { duration: ms });
}

/**
 * The blow each beat lands: when, on what, how many flecks fly, and what
 * shakes. With `gap`, every match of `on` is hit in turn, that far apart.
 */
const HITS: Partial<Record<Beat, { ms: number; gap?: number; on: string; bits: number; shake: string; px: number }>> = {
  stock: { ms: 170, gap: 250, on: ".dock .row .nm", bits: 0, shake: ".dock .paper", px: 7 },
  land: { ms: 190, on: ".cl.live", bits: 50, shake: ".hand", px: 9 },
  call: { ms: OFFER_MS + 100, on: ".offer", bits: 60, shake: ".chat", px: 12 },
  sold: { ms: 90, on: ".soldprice", bits: 120, shake: ".chat", px: 14 },
  reveal: { ms: 330, on: ".slot.pick", bits: 150, shake: ".hand", px: 16 },
  left: { ms: 330, on: ".slot.other", bits: 30, shake: ".slot.other .cd", px: 6 },
};

export function useHits(beat: Beat) {
  useEffect(() => {
    if (still()) return;
    const over = beat === "won" && document.querySelector(".hand, .presult");
    if (over) rain(over, 320);
    const hit = HITS[beat];
    if (!hit) return;
    const { ms, gap, on, bits, shake, px } = hit;
    const ids = Array.from({ length: gap ? document.querySelectorAll(on).length : 1 }, (_, i) =>
      setTimeout(() => {
        const at = document.querySelectorAll(on)[i];
        const shaken = document.querySelector(shake);
        if (at) burst(at, bits);
        if (shaken) jolt(shaken, px, gap);
      }, ms + i * (gap ?? 0)),
    );
    return () => ids.forEach(clearTimeout);
  }, [beat]);
}

/** Leans the card under the pointer toward it. CSS reads --rx and --ry. */
export function lean(e: PointerEvent) {
  const card = (e.target as Element).closest<HTMLElement>(".can, .slot");
  if (!card || still()) return;
  const { left, top, width, height } = card.getBoundingClientRect();
  card.style.setProperty("--ry", `${((e.clientX - left) / width - 0.5) * 36}deg`);
  card.style.setProperty("--rx", `${(0.5 - (e.clientY - top) / height) * 28}deg`);
}

const PHONE = "(max-width: 999px)";

/** Scales the 1280 x 800 stage to the window, like a game, and says if this is a phone. */
export function useStage() {
  const [phone, setPhone] = useState(() => matchMedia(PHONE).matches);
  useEffect(() => {
    const fit = () => {
      const zoom = Math.max(0.78, Math.min(innerWidth / 1280, innerHeight / 800));
      const { style } = document.documentElement;
      style.setProperty("--zoom", String(zoom));
      // How far a panel slides to clear the window's edge.
      style.setProperty("--off", `${Math.max(0, (innerWidth / zoom - 1280) / 2) + 430}px`);
      setPhone(matchMedia(PHONE).matches);
    };
    fit();
    addEventListener("resize", fit);
    return () => removeEventListener("resize", fit);
  }, []);
  return phone;
}
