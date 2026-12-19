import { useState, type ReactNode } from "react";
import * as deal from "../../client/deal.ts";
import * as fair from "../../client/fair.ts";
import { prizeLabel } from "./labels.ts";

interface Props {
  round: deal.PaidRound;
  checks: fair.Check[];
  oracleKey: Uint8Array;
  /** RPC endpoint of the rollup that holds the draws. */
  rollup: string;
}

const Link = ({ to, children }: { to: string; children: ReactNode }) => (
  <a href={to} target="_blank" rel="noreferrer">
    {children}
  </a>
);

/** Shows a player why the round was fair, in steps they can redo without trusting this page. */
export function FairnessReport({ round, checks, oracleKey, rollup }: Props) {
  return (
    <div className="proof">
      <h3>
        {checks.every((c) => c.ok)
          ? `Round #${round.round}: every prize was drawn fairly`
          : `Round #${round.round}: something does not match`}
      </h3>
      <p>We don't choose what is in your boxes. Nobody does. Here is what happens each time you open one:</p>
      <ol>
        <li>The game asks an outside randomness service, run by MagicBlock, for a number.</li>
        <li>
          The service answers with a number and a seal. Each request has only one number that a genuine seal fits, so
          nobody can swap in a number they like better. Not us, and not the service.
        </li>
        <li>The number picks your prize with one division.</li>
      </ol>
      <p>Open any draw below to redo its sum, or try to cheat and see what happens.</p>
      {checks.map((check, i) => (
        <DrawProof key={check.signature} {...{ round, check, oracleKey, rollup }} open={i === checks.length - 1} />
      ))}
      <details>
        <summary>Who makes the seals, and why can't you fake one?</summary>
        <p>
          The service makes each seal with a secret key that only it has. Its public key works the other way around: it
          can check a seal but cannot make one. That key is{" "}
          <Link to={`https://explorer.solana.com/address/${fair.oracleKeyAccount().toBase58()}?cluster=devnet`}>
            published on Solana
          </Link>
          , not by us.
        </p>
        <p>
          The same check already ran when you played. The service's own program checks every seal before it passes a
          number to the game. This page repeats it in your browser.
        </p>
        <p>The one thing the service can do is not answer. You can then ask again, and get a new number.</p>
      </details>
    </div>
  );
}

function DrawProof({ round, check, oracleKey, rollup, open }: Omit<Props, "checks"> & { check: fair.Check; open: boolean }) {
  const [fake, setFake] = useState<Uint8Array>();
  const { boxIdx, number, left, proof } = check;
  const isBoard = boxIdx === undefined;
  const label = (slot: number) => prizeLabel(slot, round.board);
  const tx = `https://explorer.solana.com/tx/${check.signature}?cluster=custom&customUrl=${encodeURIComponent(rollup)}`;
  const sum = `https://www.wolframalpha.com/input?i=${number}+mod+${left.length}`;
  const fakeNumber = fake && fair.numberFrom(fair.randomnessOf(fake));
  const cheat = (slot?: number) =>
    setFake(fair.forge(proof, (r) => slot === undefined || fair.slotFrom(fair.numberFrom(r), left) === slot));

  return (
    <details open={open}>
      <summary>
        {isBoard ? "Which asset goes on which prize" : `Box #${boxIdx + 1}: ${label(round.boxes[boxIdx])}`}{" "}
        <span className={check.ok ? "good" : "bad"}>{check.ok ? "✓ fair" : "✗ does not match"}</span>
      </summary>

      <p>
        The number was <span className="number">{number.toLocaleString("en-US")}</span>.
      </p>
      {isBoard ? (
        <p>
          It shuffled the eight assets over the eight prizes, like a deck of cards. That changes which asset you can win,
          never how much.
        </p>
      ) : (
        <>
          <p>{left.length} prizes were still in play, counted from 0:</p>
          <ol start={0}>
            {left.map((slot) => (
              <li key={slot} className={slot === fair.slotFrom(number, left) ? "picked" : ""}>
                {label(slot)}
              </li>
            ))}
          </ol>
          <p>
            Divide the number by {left.length} and the remainder is {String(number % BigInt(left.length))}. That is the
            prize in your box. <Link to={sum}>Redo this sum on WolframAlpha</Link>
          </p>
        </>
      )}

      <p>
        {check.genuine ? (
          <span className="good">✓ The seal is genuine.</span>
        ) : (
          <span className="bad">✗ The seal does not fit this number.</span>
        )}{" "}
        Don't take this page's word for it: <Link to={tx}>see the original on Solana Explorer</Link>. Press Connect when
        it asks about {new URL(rollup).host}, the MagicBlock network the game runs on. Then look for "Solana Vrf: Provide
        Randomness" and the status Success.
      </p>

      <p>Think it could be rigged? Try it. Swap in a different number:</p>
      <div className="fakes">
        {isBoard ? (
          <button className="action secondary" onClick={() => cheat()}>
            Any other number
          </button>
        ) : (
          left
            .filter((slot) => slot !== round.boxes[boxIdx])
            .map((slot) => (
              <button key={slot} className="action secondary" onClick={() => cheat(slot)}>
                Make it {label(slot)}
              </button>
            ))
        )}
      </div>
      {fake && (
        <p>
          The number <span className="number">{fakeNumber!.toLocaleString("en-US")}</span>{" "}
          {isBoard
            ? "would shuffle the assets differently."
            : `would put ${label(fair.slotFrom(fakeNumber!, left))} in this box.`}{" "}
          {fair.isGenuine(oracleKey, fake) ? (
            <span className="good">✓ The seal fits.</span>
          ) : (
            <span className="bad">✗ Caught. The seal was made for the real number and does not fit this one.</span>
          )}
        </p>
      )}

      <details>
        <summary>Raw data, for developers</summary>
        {[
          ["Request", proof.subarray(0, 32)],
          ["Answer (its SHA-256 gives the number)", proof.subarray(32, 64)],
          ["Seal", proof.subarray(64)],
          ["Public key", oracleKey],
        ].map(([name, bytes]) => (
          <p key={name as string}>
            {name as string}: <span className="number">{Buffer.from(bytes as Uint8Array).toString("hex")}</span>
          </p>
        ))}
      </details>
    </details>
  );
}
