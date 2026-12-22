// Every sound in the game, and the one switch that silences them all.
const clip = (url: URL) => new Audio(url.href);

const EFFECTS = {
  entry: clip(new URL("./sounds/entry.m4a", import.meta.url)),
  call: clip(new URL("./sounds/call.m4a", import.meta.url)),
  banker: clip(new URL("./sounds/banker.m4a", import.meta.url)),
  chat: clip(new URL("./sounds/chat.m4a", import.meta.url)),
  offer: clip(new URL("./sounds/offer.m4a", import.meta.url)),
  deal: clip(new URL("./sounds/deal.m4a", import.meta.url)),
  nodeal: clip(new URL("./sounds/nodeal.m4a", import.meta.url)),
  click: clip(new URL("./sounds/click.m4a", import.meta.url)),
  win: clip(new URL("./sounds/win.m4a", import.meta.url)),
  lose: clip(new URL("./sounds/lose.m4a", import.meta.url)),
};
export type Effect = keyof typeof EFFECTS;

const music = clip(new URL("./sounds/music.m4a", import.meta.url));
music.loop = true;
music.volume = 0.5;
const playMusic = () => void (on ? music.play().catch(() => {}) : music.pause());
// Browsers start audio only after the player interacts, so the music waits for that.
addEventListener("pointerdown", playMusic, { once: true });

let on = localStorage.getItem("wildcard.music") !== "off";
export const soundOn = () => on;

export function setSound(next: boolean) {
  on = next;
  localStorage.setItem("wildcard.music", on ? "on" : "off");
  playMusic();
}

export function play(effect: Effect) {
  if (!on) return;
  const audio = EFFECTS[effect];
  audio.currentTime = 0;
  void audio.play().catch(() => {});
}
