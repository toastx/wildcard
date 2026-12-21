// Where a player signs in: the name they pick goes on every payout sheet.
import { useEffect, useState, type FormEvent } from "react";
import { Clip, Mug, Room } from "./Game.tsx";
import { still, useStage } from "./juice.ts";

const KEY = "wildcard.name";
const MAX = 16;
/** The ink runs along the line before the sheet is put away. */
const INK_MS = 1100;

/** The name on the sheets, kept in this browser. Undefined until the player signs. */
export function useName() {
  const [name, setName] = useState(() => localStorage.getItem(KEY) ?? undefined);
  const sign = (next: string) => {
    localStorage.setItem(KEY, next);
    setName(next);
  };
  return [name, sign] as const;
}

export function Sign({ name: old, onSign }: { name?: string; onSign: (name: string) => void }) {
  useStage();
  const [text, setText] = useState(old ?? "");
  const [signed, setSigned] = useState(false);
  const name = text.trim().replace(/\s+/g, " ");
  useEffect(() => {
    if (!signed) return;
    const id = setTimeout(onSign, still() ? 0 : INK_MS, name);
    return () => clearTimeout(id);
  }, [signed]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name) setSigned(true);
  };
  const line = signed ? "Too late to back out now." : name ? `“${name}”... sure, I’ve heard worse.` : "New face. What do they call you?";
  return (
    <Room beat="signing" popup={old !== undefined} lcd={!old && <div className="lcd">FIRST VISIT</div>}>
      <div className="says">
        <Mug size={44} />
        <div>
          <div className="px">THE BANKER</div>
          <span className="bb" role="status">
            {line}
          </span>
        </div>
      </div>
      <form className="paper contract" onSubmit={submit}>
        <Clip />
        <h2 className="px">{old ? "New name?" : "New at the table."}</h2>
        <p>Pick a name. It goes on every sheet you sign.</p>
        <label className="px" htmlFor="name">
          YOUR NAME AT THE TABLE
        </label>
        <div className="namebox">
          <input id="name" value={text} maxLength={MAX} readOnly={signed} autoFocus autoComplete="nickname" spellCheck={false} onChange={(e) => setText(e.target.value)} />
          <span className="px" aria-hidden="true">
            {text.length}/{MAX}
          </span>
        </div>
        <p className="ok">{name && "Looks good. Sign when ready."}</p>
        <div className="signed">
          <span className="px">SIGNED</span>
          <i>
            <span className={signed ? "ink" : "faint"}>{name}</span>
          </i>
        </div>
        <button className="btn" disabled={!name || signed}>
          SIGN THE SHEET
        </button>
        <p className="later">To change it later, click your name on the payout sheet.</p>
      </form>
    </Room>
  );
}

/** The same sheet again, over the table, to sign another name. */
export function Rename({ name, setName, onClose }: { name: string; setName: (name: string) => void; onClose: () => void }) {
  return (
    <dialog className="rename" aria-label="Change your name" ref={(d) => void (d && !d.open && d.showModal())} onClose={onClose}>
      <Sign
        name={name}
        onSign={(next) => {
          setName(next);
          onClose();
        }}
      />
      <button className="link" onClick={onClose}>
        Never mind
      </button>
    </dialog>
  );
}
