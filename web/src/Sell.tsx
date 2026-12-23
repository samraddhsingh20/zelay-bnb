import { useState, type FormEvent, type ReactNode } from 'react';
import { isAddress, parseUnits, zeroAddress, type Address } from 'viem';
import { bytesToHex, keyHashFromAddress } from '@zelay/zcash';
import { message, show } from './chain.ts';
import { parseZec } from './Pay.tsx';
import { Problem, usePoll, type Ctx } from './App.tsx';

export function Sell({ ctx }: { ctx: Ctx }) {
  const { data: offers, reload } = usePoll(() => ctx.z.offers(), 20_000, [ctx.z]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [done, setDone] = useState(false);
  const { bnb } = ctx.z;

  const act = async (f: (account: Address) => Promise<void>) => {
    setBusy(true);
    setProblem(undefined);
    setDone(false);
    try {
      await f(ctx.account ?? (await ctx.connect()));
      setDone(true);
      reload();
    } catch (e) {
      setProblem(message(e));
    } finally {
      setBusy(false);
    }
  };

  const create = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    void act(async (account) => {
      const token = v.token!.trim() || zeroAddress;
      if (!isAddress(token)) throw new Error('The token must be a contract address, or empty for BNB.');
      const { decimals } = await ctx.z.token(token);
      const number = (s: string, d: number) => {
        if (!/^\d+(\.\d+)?$/.test(s.trim())) throw new Error(`“${s}” is not a number.`);
        return parseUnits(s.trim(), d);
      };
      const minZat = parseZec(v.min!);
      const maxZat = parseZec(v.max!);
      if (!minZat || !maxZat || minZat > maxZat) throw new Error('The smallest payment must be above zero and not larger than the largest.');
      const confirmations = Number(v.confirmations);
      if (!Number.isInteger(confirmations) || confirmations < 1 || confirmations > 100) throw new Error('Zcash blocks to wait must be a whole number from 1 to 100.');
      await ctx.z.createOffer(account, {
        token, amount: number(v.amount!, decimals), price: number(v.price!, decimals), minZat, maxZat, confirmations,
        zecKeyHash: `0x${bytesToHex(keyHashFromAddress(v.zec!, ctx.z.zcash))}`, bond: number(v.bond!, 18),
      });
    });
  };

  const mine = offers?.filter((f) => f.seller.toLowerCase() === ctx.account?.toLowerCase()) ?? [];
  return (
    <main className="band hero">
      <div className="pitch">
        <h1>Sell BNB or tokens for ZEC</h1>
        <p>Lock what you want to sell at a price you choose. Buyers send ZEC to addresses that only your Zcash key can spend. Your tokens leave only after BNB Chain has checked such a payment.</p>
        <p>You can stop at any time and take back everything that is not reserved. A reservation that is never paid frees up after 6 hours.</p>
        {mine.length > 0 && <h2>Your offers</h2>}
        <ul className="list">
          {mine.map((f) => (
            <li key={String(f.id)}>
              <div>
                <strong>{show(f.available, f.decimals)} {f.symbol}</strong>
                <span>1 ZEC = {show(f.price, f.decimals)} {f.symbol}</span>
                {f.closed && f.available === 0n
                  ? <span className="tag">Closed</span>
                  : <button className="quiet" disabled={busy} onClick={() => act((a) => ctx.z.closeOffer(a, f.id))}>Stop and withdraw</button>}
              </div>
            </li>
          ))}
        </ul>
      </div>
      <form className="ticket plain" onSubmit={create}>
        <Field name="zec" label={`Your Zcash address (${ctx.z.zcash === 'mainnet' ? 't1' : 'tm'}…)`} hint={<>Make it with <code>node relayer/src/collect.ts key {ctx.z.zcash} my.key</code>. Ordinary wallets cannot collect from order addresses.</>} mono />
        <Field name="token" label="Token contract" hint={`Leave empty to sell ${bnb}.`} mono optional />
        <Field name="amount" label="Amount to sell" value="0.1" />
        <Field name="price" label="Price for 1 ZEC" value="0.5" hint={`In ${bnb} or your token.`} />
        <Field name="min" label="Smallest payment in ZEC" value="0.01" />
        <Field name="max" label="Largest payment in ZEC" value="0.2" />
        <Field name="confirmations" label="Zcash blocks to wait" value="24" hint="One block takes about 25 seconds." />
        <Field name="bond" label={`Buyer’s deposit in ${bnb}`} value="0.001" hint="You keep it if they reserve and never pay." />
        <div className="full">
          <Problem>{problem}</Problem>
          {done && <p role="status">Done. BNB Chain has confirmed it.</p>}
          <button disabled={busy}>{busy ? 'Confirm in your wallet…' : 'Create the offer'}</button>
        </div>
      </form>
    </main>
  );
}

function Field(p: { name: string; label: string; value?: string; hint?: ReactNode; mono?: boolean; optional?: boolean }) {
  return (
    <div className={p.mono ? 'full' : 'half'}>
      <label htmlFor={p.name}>{p.label}</label>
      <input id={p.name} name={p.name} defaultValue={p.value} required={!p.optional} className={p.mono ? 'mono' : undefined} autoComplete="off" spellCheck={false} />
      {p.hint && <p className="hint">{p.hint}</p>}
    </div>
  );
}
