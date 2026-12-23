import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Address } from 'viem';
import { Zelay, message, type Deployment } from './chain.ts';
import { Pay } from './Pay.tsx';
import { OrderPage, Orders } from './Order.tsx';
import { Sell } from './Sell.tsx';
import { Check } from './Check.tsx';

const TABS = [['pay', 'Pay'], ['orders', 'Payments'], ['sell', 'Sell for ZEC'], ['check', 'Check a block']] as const;

export interface Ctx {
  z: Zelay;
  account?: Address;
  connect: () => Promise<Address>;
}

function useHash(): string[] {
  const read = () => location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => { setRoute(read()); scrollTo(0, 0); };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return route;
}

/** Loads now and then every `ms`. Keeps the last good value when a reload fails. */
export function usePoll<T>(load: () => Promise<T>, ms: number, deps: unknown[]): { data?: T; error?: string; reload: () => void } {
  const [state, set] = useState<{ data?: T; error?: string }>({});
  const fn = useRef(load);
  fn.current = load;
  const reload = useCallback(() => {
    fn.current().then((data) => set({ data }), (e) => set((s) => ({ ...s, error: message(e) })));
  }, []);
  useEffect(() => {
    set({});
    let live = true;
    const run = () => fn.current().then((data) => live && set({ data }), (e) => live && set((s) => ({ ...s, error: message(e) })));
    run();
    const t = setInterval(run, ms);
    return () => { live = false; clearInterval(t); };
  }, deps);
  return { ...state, reload };
}

export function Problem({ children }: { children?: ReactNode }) {
  return children ? <p className="problem" role="alert">{children}</p> : null;
}

export function App() {
  const [z, setZ] = useState<Zelay>();
  const [error, setError] = useState<string>();
  const [account, setAccount] = useState<Address>();
  const [page = 'pay', arg] = useHash();

  useEffect(() => {
    fetch('./deployment.json')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('missing'))))
      .then((d: Deployment) => setZ(new Zelay(d)))
      .catch(() => setError('This copy of Zelay has no contracts configured yet. Add deployment.json next to index.html.'));
  }, []);

  if (!z) return <main className="band">{error ? <Problem>{error}</Problem> : <p>Loading…</p>}</main>;
  const ctx: Ctx = {
    z, account,
    connect: async () => {
      const a = await z.connect();
      setAccount(a);
      return a;
    },
  };
  return (
    <>
      <header className="top">
        <a className="logo" href="#/pay">Zelay</a>
        <nav>{TABS.map(([id, label]) => <a key={id} href={`#/${id}`} aria-current={page === id ? 'page' : undefined}>{label}</a>)}</nav>
        {account
          ? <span className="account mono">{account.slice(0, 6)}…{account.slice(-4)}</span>
          : <button className="quiet" onClick={() => ctx.connect().catch((e) => setError(message(e)))}>Connect BNB wallet</button>}
      </header>
      {z.d.zcashNetwork !== 'mainnet' && (
        <p className="network">Test version. It uses {z.d.zcashNetwork === 'devnet' ? 'local test chains' : 'Zcash testnet and BNB testnet'}, where coins have no value.</p>
      )}
      {error && <div className="band slim"><Problem>{error}</Problem></div>}
      {page === 'order' && /^\d{1,18}$/.test(arg ?? '') ? <OrderPage ctx={ctx} id={BigInt(arg!)} />
        : page === 'orders' ? <Orders ctx={ctx} />
        : page === 'sell' ? <Sell ctx={ctx} />
        : page === 'check' ? <Check ctx={ctx} />
        : <Pay ctx={ctx} />}
      <Tip z={z} />
    </>
  );
}

function Tip({ z }: { z: Zelay }) {
  const { data } = usePoll(() => z.tip(), 15_000, [z]);
  const age = data ? Math.max(0, Math.floor(Date.now() / 1000) - data.time) : 0;
  return (
    <footer className="band">
      <p>
        {data
          ? <>BNB Chain has checked Zcash up to block <strong>{data.height.toLocaleString('en-US')}</strong>, mined {age < 90 ? 'just now' : age < 5400 ? `${Math.round(age / 60)} minutes ago` : `${Math.round(age / 3600)} hours ago`}.</>
          : 'Reading the Zcash light client on BNB Chain…'}
      </p>
      <p>Zelay has no owner and no admin key. It has not been audited.</p>
    </footer>
  );
}
