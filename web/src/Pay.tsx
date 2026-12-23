import { useState } from 'react';
import { isAddress, parseUnits, type Address } from 'viem';
import { bestOffer, message, onSale, quote, show, type Offer } from './chain.ts';
import { Problem, usePoll, type Ctx } from './App.tsx';

export const parseZec = (s: string): bigint | undefined => (/^\d{1,8}(\.\d{1,8})?$/.test(s.trim()) ? parseUnits(s.trim(), 8) : undefined);

function why(offers: Offer[], zat: bigint, symbol: string): string {
  const open = offers.filter((f) => onSale(f) && f.symbol === symbol);
  if (open.length === 0) return 'Nothing is for sale right now.';
  const min = open.reduce((m, f) => (f.minZat < m ? f.minZat : m), open[0]!.minZat);
  if (zat < min) return `The smallest payment is ${show(min, 8, 8)} ZEC.`;
  return 'No single offer is large enough. Try a smaller amount.';
}

const STALE = 3_600; // seconds since the newest Zcash block that BNB Chain knows

export function Pay({ ctx }: { ctx: Ctx }) {
  const { data: offers, error } = usePoll(() => ctx.z.offers(), 20_000, [ctx.z]);
  const { data: tip } = usePoll(() => ctx.z.tip(), 60_000, [ctx.z]);
  const [zec, setZec] = useState('0.5');
  const [to, setTo] = useState('');
  const [symbol, setSymbol] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const symbols = [...new Set((offers ?? []).filter(onSale).map((f) => f.symbol))];
  const coin = symbols.includes(symbol) ? symbol : symbols[0] ?? '';
  const zat = parseZec(zec);
  const offer = zat ? bestOffer(offers ?? [], zat, coin) : undefined;

  const submit = async () => {
    setProblem(undefined);
    const recipient = to.trim();
    if (!isAddress(recipient)) return setProblem('Enter the BNB Chain address that should be paid. It starts with 0x.');
    if (!offer || !zat) return setProblem('Choose an amount that an offer can fill.');
    setBusy(true);
    try {
      const account = ctx.account ?? (await ctx.connect());
      const id = await ctx.z.reserve(account, offer, zat, recipient as Address);
      location.hash = `#/order/${id}`;
    } catch (e) {
      setProblem(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="band hero">
      <div className="pitch">
        <h1>Pay any BNB Chain address from shielded ZEC</h1>
        <p>Send ZEC from your usual Zcash wallet. BNB Chain checks the Zcash payment itself, then pays the recipient. No bridge holds your money and no company approves the transfer.</p>
      </div>
      <form className="ticket" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div className="half">
          <label htmlFor="zec">You send</label>
          <div className="amount">
            <input id="zec" inputMode="decimal" autoComplete="off" value={zec} onChange={(e) => setZec(e.target.value)} />
            <span>ZEC</span>
          </div>
          <p className="hint">From your shielded balance</p>
        </div>
        <div className="tear" aria-hidden="true" />
        <div className="half">
          <label htmlFor="coin">They receive</label>
          <div className="amount">
            <output htmlFor="zec">{offer && zat ? show(quote(offer, zat), offer.decimals) : '0'}</output>
            {symbols.length > 1
              ? <select id="coin" value={coin} onChange={(e) => setSymbol(e.target.value)}>{symbols.map((s) => <option key={s}>{s}</option>)}</select>
              : <span id="coin">{coin || 'BNB'}</span>}
          </div>
          <p className="hint">
            {offer
              ? <>Fixed rate: 1 ZEC = {show(offer.price, offer.decimals)} {offer.symbol}</>
              : error ?? (!offers ? 'Loading offers…' : zat ? why(offers, zat, coin) : 'Enter an amount in ZEC.')}
          </p>
        </div>
        <div className="full">
          <label htmlFor="to">Recipient on BNB Chain</label>
          <input id="to" className="mono" placeholder="0x…" autoComplete="off" spellCheck={false} value={to} onChange={(e) => setTo(e.target.value)} />
          <p className="hint">A new, empty address works. It needs no BNB to be paid.</p>
        </div>
        <div className="full">
          <Problem>{problem}</Problem>
          {offers && symbols.length === 0 && (
            <p>No seller has an open offer. You can look at <a href="#/orders">finished payments</a>, <a href="#/check">check a Zcash block</a> or <a href="#/sell">make an offer</a>.</p>
          )}
          {offer && tip && Date.now() / 1000 - tip.time > STALE && (
            <p className="problem" role="alert">No relayer has sent Zcash blocks to BNB Chain for over an hour. Your payment would wait until someone runs one.</p>
          )}
          <button disabled={busy || !offer}>{busy ? 'Confirm in your wallet…' : 'Reserve and get the Zcash address'}</button>
          {offer && (
            <p className="hint">
              Reserving takes one BNB Chain transaction{offer.bond > 0n && <> and a {show(offer.bond, 18)} {ctx.z.bnb} deposit, which you get back when the ZEC arrives</>}. Any wallet can make it, so it does not have to be the recipient’s.
            </p>
          )}
        </div>
      </form>
      <section className="privacy">
        <h2>What others can see</h2>
        <table>
          <thead><tr><th scope="col"> </th><th scope="col">On Zcash</th><th scope="col">On BNB Chain</th></tr></thead>
          <tbody>
            <tr><th scope="row">Your Zcash address and balance</th><td className="hid">Hidden</td><td className="hid">Hidden</td></tr>
            <tr><th scope="row">Amount and time</th><td>Public</td><td>Public</td></tr>
            <tr><th scope="row">Recipient</th><td>Public, through the payment’s address</td><td>Public</td></tr>
            <tr><th scope="row">Wallet that reserves</th><td className="hid">Hidden</td><td>Public</td></tr>
          </tbody>
        </table>
      </section>
    </main>
  );
}
