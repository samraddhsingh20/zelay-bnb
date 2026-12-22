import { useEffect, useState } from 'react';
import type { Hex } from 'viem';
import { message } from './chain.ts';
import { Problem, type Ctx } from './App.tsx';
import samples from './real-headers.json';

const PARTS = [
  ['Version', 0, 4], ['Previous block', 4, 36], ['Transactions', 36, 68], ['Commitments', 68, 100],
  ['Time', 100, 104], ['Difficulty', 104, 108], ['Nonce', 108, 140], ['Proof of work', 143, 1487],
] as const;

export function Check({ ctx }: { ctx: Ctx }) {
  const [which, setWhich] = useState(0);
  const [flipped, setFlipped] = useState<number>();
  const [result, setResult] = useState<boolean>();
  const [gas, setGas] = useState<bigint>();
  const [problem, setProblem] = useState<string>();
  const original = samples[which]!;
  const header = (flipped === undefined
    ? original.header
    : original.header.slice(0, 2 + flipped) + (parseInt(original.header[2 + flipped]!, 16) ^ 1).toString(16) + original.header.slice(3 + flipped)) as Hex;

  useEffect(() => {
    let live = true;
    setResult(undefined);
    setProblem(undefined);
    ctx.z.checkProofOfWork(header).then((r) => live && setResult(r), (e) => live && setProblem(message(e)));
    ctx.z.gasForProofOfWork(header).then((g) => live && setGas(g), () => {});
    return () => { live = false; };
  }, [ctx.z, header]);

  return (
    <main className="band">
      <h1>Ask BNB Chain about a real Zcash block</h1>
      <p>Below is the header of a block from the Zcash main network. The contract runs Zcash’s own proof-of-work check on it. Click any digit to change it and ask again. This is free and needs no wallet.</p>
      <div className="row" role="group" aria-label="Block">
        {samples.map((s, i) => (
          <button key={s.height} className="quiet" aria-pressed={i === which} onClick={() => { setWhich(i); setFlipped(undefined); }}>Block {s.height.toLocaleString('en-US')}</button>
        ))}
      </div>
      <div className={`verdict ${result === undefined ? '' : result ? 'yes' : 'no'}`} role="status">
        <strong>{problem ? 'No answer' : result === undefined ? 'Checking…' : result ? 'Valid proof of work' : 'Rejected'}</strong>
        <span>{problem ?? (flipped !== undefined ? 'You changed one digit.' : gas ? `The check costs about ${Number(gas).toLocaleString('en-US')} gas.` : ' ')}</span>
        {flipped !== undefined && <button className="quiet" onClick={() => setFlipped(undefined)}>Undo the change</button>}
      </div>
      <Hexes header={header} flipped={flipped} onPick={setFlipped} />
    </main>
  );
}

function Hexes({ header, flipped, onPick }: { header: Hex; flipped?: number; onPick: (i: number) => void }) {
  const pick = (e: React.MouseEvent) => {
    const i = (e.target as HTMLElement).dataset.i;
    if (i) onPick(Number(i));
  };
  return (
    <dl className="hexes" onClick={pick}>
      {PARTS.map(([name, from, to]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd className="mono">
            {Array.from({ length: Math.min(to - from, 320) * 2 }, (_, k) => {
              const i = from * 2 + k;
              return <span key={i} data-i={i} className={i === flipped ? 'flip' : undefined}>{header[2 + i]}</span>;
            })}
            {to - from > 320 && <em> and {(to - from - 320).toLocaleString('en-US')} more bytes</em>}
          </dd>
        </div>
      ))}
    </dl>
  );
}
