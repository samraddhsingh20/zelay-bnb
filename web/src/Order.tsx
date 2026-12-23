import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { zeroAddress } from 'viem';
import { PAY_WINDOW, message, show, type Offer, type Order, type Receipt } from './chain.ts';
import { TokenWarning } from './Pay.tsx';
import { payWithNoir } from './noir.ts';
import { Problem, usePoll, type Ctx } from './App.tsx';

const now = () => Math.floor(Date.now() / 1000);
const clock = (t: number) => {
  const d = new Date(t * 1000);
  const day = d.toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' } as const;
  return d.toLocaleString([], { ...day, hour: 'numeric', minute: '2-digit' });
};

function state(o: Order): { label: string; done: boolean } {
  if (o.status === 3) return { label: 'Paid', done: true };
  if (o.status === 2) return { label: 'Expired', done: false };
  if (o.paidZat > 0n) return { label: 'Partly paid', done: false };
  return { label: now() > o.payBy ? 'Too late to pay' : 'Waiting for ZEC', done: false };
}

export function Orders({ ctx }: { ctx: Ctx }) {
  const { data, error } = usePoll(async () => {
    const orders = await ctx.z.orders();
    const offers = new Map(await Promise.all([...new Set(orders.map((o) => o.offerId))].map(async (id) => [id, await ctx.z.offer(id)] as const)));
    return orders.map((o) => ({ o, f: offers.get(o.offerId)! }));
  }, 20_000, [ctx.z]);
  return (
    <main className="band">
      <h1>Payments</h1>
      <p>Every payment on this market, newest first. This list is public.</p>
      <Problem>{error}</Problem>
      {data?.length === 0 && <p>No payments yet. <a href="#/pay">Make the first one</a>.</p>}
      <ul className="list">
        {data?.map(({ o, f }) => (
          <li key={String(o.id)}>
            <a href={`#/order/${o.id}`}>
              <strong>{show(o.zat, 8, 8)} ZEC</strong>
              <span>{show(o.amount, f.decimals)} {f.symbol} to <span className="mono">{o.recipient.slice(0, 8)}…{o.recipient.slice(-6)}</span></span>
              <span className={state(o).done ? 'tag done' : 'tag'}>{state(o).label}</span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}

export function OrderPage({ ctx, id }: { ctx: Ctx; id: bigint }) {
  const { data, error } = usePoll(async () => {
    const o = await ctx.z.order(id);
    const f = await ctx.z.offer(o.offerId);
    return { o, f, address: ctx.z.addressFor(o, f), confirmed: o.status === 1 && await ctx.z.confirm(o, f) };
  }, 6_000, [ctx.z, id]);
  if (!data) return <main className="band">{error ? <Problem>{error}</Problem> : <p>Loading payment…</p>}</main>;
  return <Ticket ctx={ctx} {...data} />;
}

const Tx = ({ base, id }: { base?: string; id: string }) => (base ? <a href={`${base}/${id}`}>{id}</a> : <>{id}</>);

function Ticket({ ctx, o, f, address, confirmed }: { ctx: Ctx; o: Order; f: Offer; address: string; confirmed: boolean }) {
  const key = `zelay:${ctx.z.d.market}:${o.id}`;
  const [sent, setSent] = useState(() => localStorage.getItem(key) ?? '');
  const [qr, setQr] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [copied, setCopied] = useState('');
  const due = o.zat - o.paidZat;
  const amount = show(due, 8, 8);
  const uri = `zcash:${address}?amount=${amount}`;
  const payable = o.status === 1 && now() <= o.payBy;
  const paid = o.status === 3;
  const [receipt, setReceipt] = useState<Receipt>();
  useEffect(() => {
    if (paid) void ctx.z.receipt(o.id).then(setReceipt, () => {}); // the page is complete without it
  }, [ctx.z, o.id, paid]);

  useEffect(() => {
    void QRCode.toString(uri, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#1b1503', light: '#0000' } }).then(setQr);
  }, [uri]);

  const remember = (txid: string) => {
    localStorage.setItem(key, txid);
    setSent(txid);
  };
  const run = async (f: () => Promise<string>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      remember(await f());
    } catch (e) {
      setProblem(message(e));
    } finally {
      setBusy(false);
    }
  };
  const demoPay = async () => {
    const r = await fetch(`${ctx.z.d.devnetApi}/pay`, { method: 'POST', body: JSON.stringify({ address, zat: String(due) }) });
    if (!r.ok) throw new Error('The demo wallet did not answer.');
    return 'demo';
  };
  const copy = (what: string, text: string) => void navigator.clipboard.writeText(text).then(() => setCopied(what));
  const minutes = Math.ceil((f.confirmations * 25) / 60);

  return (
    <main className="band hero">
      <div className="pitch">
        <h1>{paid ? `${show(o.paidOut, f.decimals)} ${f.symbol} delivered` : payable ? `Send ${amount} ZEC to this address` : 'This reservation has ended'}</h1>
        {paid
          ? <p>BNB Chain checked the Zcash payment and paid the recipient.</p>
          : payable
            ? <p>Pay before <strong>{clock(o.payBy)}</strong> from your shielded balance. The address was made for this payment only: it pays this recipient and nobody else.</p>
            : <p>Do not send ZEC to its address. A payment sent in time still counts once it is proven. <a href="#/pay">Start a new payment</a>.</p>}
        <ol className="steps">
          <li className="ok">Reserved at {clock(o.payBy - PAY_WINDOW)}</li>
          <li className={paid ? 'ok' : payable ? 'now' : ''}>{sent && !paid ? 'ZEC sent. Waiting for Zcash miners' : 'ZEC sent to the address'}</li>
          <li className={paid ? 'ok' : ''}>{f.confirmations} Zcash blocks confirm it, about {minutes} minute{minutes === 1 ? '' : 's'}</li>
          <li className={paid ? 'ok' : ''}>BNB Chain checks the proof and pays</li>
        </ol>
      </div>
      <div className="ticket">
        <div className="half">
          <span className="label">ZEC</span>
          <div className="amount"><output>{show(o.zat, 8, 8)}</output></div>
        </div>
        <div className="tear" aria-hidden="true" />
        <div className="half">
          <span className="label">{f.symbol}</span>
          <div className="amount"><output>{show(o.amount, f.decimals)}</output></div>
        </div>
        <div className="full">
          <span className="label">Recipient on BNB Chain</span>
          <p className="mono long">{ctx.z.explorer ? <a href={`${ctx.z.explorer}/address/${o.recipient}`}>{o.recipient}</a> : o.recipient}</p>
        </div>
        {f.token !== zeroAddress && <div className="full"><TokenWarning z={ctx.z} token={f.token} /></div>}
        {receipt && (
          <div className="full">
            <span className="label">Zcash payment</span>
            <p className="mono long"><Tx base={ctx.z.zcashExplorer && `${ctx.z.zcashExplorer}/tx`} id={receipt.zcash} /></p>
          </div>
        )}
        {receipt && (
          <div className="full">
            <span className="label">BNB Chain payment</span>
            <p className="mono long"><Tx base={ctx.z.explorer && `${ctx.z.explorer}/tx`} id={receipt.bnb} /></p>
          </div>
        )}
        {payable && (
          <div className="full payrow">
            <div className="qr" role="img" aria-label="QR code with the address and amount" dangerouslySetInnerHTML={{ __html: qr }} />
            <div>
              <span className="label">Zcash address</span>
              <p className="mono long">{address}</p>
              <div className="row">
                <button type="button" className="quiet" onClick={() => copy('address', address)}>{copied === 'address' ? 'Copied' : 'Copy address'}</button>
                <button type="button" className="quiet" onClick={() => copy('amount', amount)}>{copied === 'amount' ? 'Copied' : 'Copy amount'}</button>
                <a className="quiet button" href={uri}>Open wallet app</a>
              </div>
            </div>
          </div>
        )}
        {payable && (
          <div className="full">
            <Problem>{problem}</Problem>
            {ctx.z.d.devnetApi
              ? <button disabled={busy || !!sent} onClick={() => run(demoPay)}>{sent ? 'Paid from the demo wallet' : 'Pay from the demo wallet'}</button>
              : <button disabled={busy || !!sent} onClick={() => run(() => payWithNoir(ctx.z.zcash, address, amount))}>{sent ? 'Sent from Noir Wallet' : busy ? 'Confirm in Noir Wallet…' : 'Pay with Noir Wallet'}</button>}
            <p className="hint">
              This page rebuilt the address from the payment details. {confirmed
                ? 'Two separate BNB nodes gave the same details.'
                : ctx.z.d.secondRpcUrl ? 'A second BNB node did not answer, so only one node confirmed them.' : ''}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
