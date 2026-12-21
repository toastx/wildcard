// Every sound in the game, and the one switch that silences them all.
const VOLUME = 0.5;
const clip = (url: URL) => Object.assign(new Audio(url.href), { volume: VOLUME });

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

let on = localStorage.getItem("wildcard.music") !== "off";
export const soundOn = () => on;

export function setSound(next: boolean) {
  on = next;
  localStorage.setItem("wildcard.music", on ? "on" : "off");
}

export function play(effect: Effect) {
  if (!on) return;
  const audio = EFFECTS[effect];
  audio.currentTime = 0;
  void audio.play().catch(() => {});
}
