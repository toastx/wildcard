// The splash on every page load: the lamp, the name, and a bar that fills
// while the game finds the wallet and its seat.
import { useEffect, useState } from "react";

const BARS = 22;
const BAR_MS = 90;
/** How long the last bar waits for a slow wallet or RPC before the table opens anyway. */
const WAIT_MS = 6000;

export function Loading({ ready, onDone }: { ready: boolean; onDone: () => void }) {
  const [lit, setLit] = useState(0);
  const full = lit === BARS;
  useEffect(() => {
    const wait = lit === BARS - 1 && !ready;
    const id = setTimeout(full ? onDone : () => setLit(lit + 1), full ? 250 : wait ? WAIT_MS : BAR_MS);
    return () => clearTimeout(id);
  }, [lit, ready]);
  return (
    <div className="loading">
      <div className="beam" aria-hidden="true" />
      <div className="name">
        <span className="emblem" aria-hidden="true" />
        <h1 className="px">Wildcard</h1>
      </div>
      <div className="bar" role="progressbar" aria-label="Loading" aria-valuemin={0} aria-valuemax={BARS} aria-valuenow={lit}>
        {Array.from({ length: BARS }, (_, i) => (
          <i key={i} className={i < lit ? "on" : ""} />
        ))}
      </div>
    </div>
  );
}
