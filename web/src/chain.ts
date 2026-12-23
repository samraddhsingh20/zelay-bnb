import {
  createPublicClient, createWalletClient, custom, defineChain, formatUnits, http, zeroAddress,
  type Address, type Hex, type PublicClient,
} from 'viem';
import { bsc, bscTestnet } from 'viem/chains';
import { zcashHeaderChainAbi, zelayMarketAbi } from '@zelay/contracts';
import { bytesToHex, hexToBytes, p2shAddress, redeemScript, scriptHashOf, toDisplay, type ZcashNetwork } from '@zelay/zcash';

/** The two transactions of a finished payment. */
export interface Receipt { zcash: string; bnb: Hex }

export interface Deployment {
  bnbChainId: number;
  zcashNetwork: 'mainnet' | 'testnet' | 'devnet';
  headerChain: Address;
  market: Address;
  deployBlock: number;
  rpcUrl?: string;
  secondRpcUrl?: string; // another operator's node, to confirm payment details
  receipts?: Record<string, Receipt>; // by order id, for payments too old to look up in the logs
  devnetApi?: string; // local demo only: the pretend wallet
}

const local = defineChain({
  id: 31337, name: 'Local test chain', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
});
const CHAINS = [bscTestnet, bsc, local];

export const ZAT = 100_000_000n;
export const PAY_WINDOW = 7_200;

export interface Offer {
  id: bigint; seller: Address; token: Address; zecKeyHash: Hex; available: bigint; price: bigint;
  minZat: bigint; maxZat: bigint; confirmations: number; bond: bigint; closed: boolean;
  symbol: string; decimals: number; readable: boolean;
}
export interface Order {
  id: bigint; offerId: bigint; recipient: Address; payer: Address; amount: bigint; paidOut: bigint; tip: bigint;
  zat: bigint; paidZat: bigint; payBy: number; status: number; scriptHash: Hex;
}

const erc20 = [
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [] },
] as const;

interface Eip1193 { request(a: { method: string; params?: unknown }): Promise<unknown> }
declare global { interface Window { ethereum?: Eip1193 } }

interface Token { symbol: string; decimals: number; readable: boolean }

/** Anyone can create a token with any name, so names are cut to size and none may pass for BNB. */
export function tokenName(symbol: string, address: Address): string {
  const clean = symbol.replace(/[^A-Za-z0-9.$+-]/g, '').slice(0, 12);
  return !clean || /bnb/i.test(clean) ? `token ${address.slice(0, 6)}…${address.slice(-4)}` : clean;
}

export class Zelay {
  readonly d: Deployment;
  readonly pub: PublicClient;
  private readonly second?: PublicClient;
  readonly chain;
  readonly explorer?: string;
  readonly zcashExplorer?: string;
  readonly bnb: string;
  /** Zcash addresses use the testnet format on devnet too. */
  readonly zcash: ZcashNetwork;
  private readonly tokens = new Map<Address, Promise<Token>>();

  constructor(d: Deployment) {
    this.d = d;
    this.chain = CHAINS.find((c) => c.id === d.bnbChainId)!;
    this.pub = createPublicClient({ chain: this.chain, transport: http(d.rpcUrl), batch: { multicall: false } }) as PublicClient;
    if (d.secondRpcUrl) this.second = createPublicClient({ chain: this.chain, transport: http(d.secondRpcUrl) }) as PublicClient;
    this.explorer = this.chain.blockExplorers?.default.url;
    this.zcashExplorer = d.zcashNetwork === 'testnet' ? 'https://testnet.zecblock.com' : undefined;
    this.bnb = d.bnbChainId === 56 ? 'BNB' : 'tBNB';
    this.zcash = d.zcashNetwork === 'mainnet' ? 'mainnet' : 'testnet';
  }

  private market = <const T extends string>(functionName: T, args: readonly unknown[] = []) =>
    this.pub.readContract({ address: this.d.market, abi: zelayMarketAbi, functionName, args } as never) as Promise<unknown>;
  private light = (functionName: string, args: readonly unknown[] = []) =>
    this.pub.readContract({ address: this.d.headerChain, abi: zcashHeaderChainAbi, functionName, args } as never) as Promise<unknown>;

  token(address: Address): Promise<Token> {
    if (address === zeroAddress) return Promise.resolve({ symbol: this.bnb, decimals: 18, readable: true });
    let t = this.tokens.get(address);
    if (!t) {
      t = Promise.all([
        this.pub.readContract({ address, abi: erc20, functionName: 'symbol' }),
        this.pub.readContract({ address, abi: erc20, functionName: 'decimals' }),
      ]).then(([symbol, decimals]) => ({ symbol: tokenName(symbol, address), decimals, readable: true })).catch((e) => {
        if (!/reverted|returned no data/.test((e as Error).message)) throw e;
        return { symbol: tokenName('', address), decimals: 0, readable: false }; // no name: amounts show in its smallest unit
      });
      t.catch(() => this.tokens.delete(address)); // may have been the node, so ask again next time
      this.tokens.set(address, t);
    }
    return t;
  }

  async offer(id: bigint): Promise<Offer> {
    const o = (await this.market('offers', [id])) as Omit<Offer, 'id' | keyof Token>;
    return { ...o, id, ...(await this.token(o.token)) };
  }
  async offers(): Promise<Offer[]> {
    const n = Number(await this.market('offerCount'));
    return Promise.all(Array.from({ length: Math.min(n, 200) }, (_, i) => this.offer(BigInt(n - 1 - i))));
  }
  async order(id: bigint): Promise<Order> {
    return { ...((await this.market('orders', [id])) as Omit<Order, 'id'>), id };
  }
  async orders(max = 50): Promise<Order[]> {
    const n = Number(await this.market('orderCount'));
    return Promise.all(Array.from({ length: Math.min(n, max) }, (_, i) => this.order(BigInt(n - 1 - i))));
  }

  /**
   * Asks a second BNB node for the seller's Zcash key and the recipient, because a node that lies about them could
   * send the ZEC to someone else. Returns false when there is no answer, and throws when the nodes disagree.
   */
  async confirm(o: Order, f: Offer): Promise<boolean> {
    if (!this.second) return false;
    const read = <T,>(functionName: string, id: bigint) =>
      this.second!.readContract({ address: this.d.market, abi: zelayMarketAbi, functionName, args: [id] } as never) as Promise<T>;
    let order: Order;
    let offer: Offer;
    try {
      [order, offer] = await Promise.all([read<Order>('orders', o.id), read<Offer>('offers', o.offerId)]);
    } catch {
      return false;
    }
    const same = order.offerId === o.offerId && order.recipient === o.recipient && order.scriptHash === o.scriptHash
      && order.zat === o.zat && offer.zecKeyHash === f.zecKeyHash;
    if (!same) throw new Error('Two BNB nodes disagree about this payment. Do not pay it.');
    return true;
  }

  /** The order's Zcash address, rebuilt here. Throws if it is not the one in the contract. */
  addressFor(o: Order, f: Offer): string {
    const hash = scriptHashOf(redeemScript({
      chainId: BigInt(this.d.bnbChainId), market: this.d.market, orderId: o.id, recipient: o.recipient,
      zecKeyHash: hexToBytes(f.zecKeyHash.slice(2)),
    }));
    if (`0x${bytesToHex(hash)}` !== o.scriptHash) throw new Error('The payment address does not match this order. Do not pay it.');
    return p2shAddress(hash, this.zcash);
  }

  /** Where to see a finished payment. Public nodes only search a few thousand blocks, so older ones may be missing. */
  async receipt(id: bigint): Promise<Receipt | undefined> {
    const known = this.d.receipts?.[String(id)];
    if (known) return known;
    const head = await this.pub.getBlockNumber();
    const [log] = await this.pub.getContractEvents({
      address: this.d.market, abi: zelayMarketAbi, eventName: 'OrderPaid', args: { orderId: id }, strict: true,
      fromBlock: head > 4_900n ? head - 4_900n : 0n, toBlock: head,
    });
    return log && { zcash: toDisplay(hexToBytes(log.args.zcashTxid.slice(2))), bnb: log.transactionHash };
  }

  async tip(): Promise<{ height: number; time: number; hash: string }> {
    const hash = (await this.light('tip')) as Hex;
    const [, height, time] = (await this.light('headers', [hash])) as [bigint, number, number, number];
    return { height, time, hash: toDisplay(hexToBytes(hash.slice(2))) };
  }
  checkProofOfWork(header: Hex): Promise<boolean> {
    return this.light('checkProofOfWork', [header]) as Promise<boolean>;
  }
  gasForProofOfWork(header: Hex): Promise<bigint> {
    return this.pub.estimateContractGas({
      address: this.d.headerChain, abi: zcashHeaderChainAbi, functionName: 'checkProofOfWork', args: [header], account: zeroAddress,
    } as never);
  }

  /** The visitor's wallet. The local demo has its own, so it works without a browser extension. */
  private wallet(): Eip1193 | undefined {
    if (!this.d.devnetApi) return window.ethereum;
    const request = this.pub.request as unknown as Eip1193['request'];
    return {
      request: async (a) => {
        if (a.method === 'eth_requestAccounts' || a.method === 'eth_accounts') {
          return ((await request({ method: 'eth_accounts' })) as Address[]).slice(1, 2); // the first one is the seller
        }
        return request(a);
      },
    };
  }

  async connect(): Promise<Address> {
    const eth = this.wallet();
    if (!eth) throw new Error('No BNB Chain wallet found in this browser. Install MetaMask, Rabby or Trust Wallet.');
    const w = createWalletClient({ chain: this.chain, transport: custom(eth) });
    const [account] = await w.requestAddresses();
    if ((await w.getChainId()) !== this.chain.id) {
      try {
        await w.switchChain({ id: this.chain.id });
      } catch {
        await w.addChain({ chain: this.chain });
      }
    }
    return account!;
  }

  private async write(account: Address, address: Address, abi: readonly unknown[], functionName: string, args: unknown[], value = 0n, confirmations = 1) {
    const { request, result } = await this.pub.simulateContract({ account, address, abi, functionName, args, value } as never);
    const w = createWalletClient({ account, chain: this.chain, transport: custom(this.wallet()!) });
    const hash = await w.writeContract(request as never);
    const receipt = await this.pub.waitForTransactionReceipt({ hash, confirmations });
    if (receipt.status !== 'success') throw new Error('The transaction failed on BNB Chain.');
    return { hash, result: result as unknown, receipt };
  }

  /** Waits for a few BNB blocks, because a reorganization could give the order another id and so another Zcash address. */
  async reserve(account: Address, f: Offer, zat: bigint, recipient: Address): Promise<bigint> {
    const depth = this.d.bnbChainId === LOCAL_CHAIN ? 1 : 5;
    const { receipt } = await this.write(account, this.d.market, zelayMarketAbi, 'reserve', [f.id, zat, recipient, 0n], f.bond, depth);
    // The id comes from the event: another reservation may have landed between simulation and inclusion.
    const log = receipt.logs.find((l) => l.address.toLowerCase() === this.d.market.toLowerCase());
    return BigInt(log!.topics[1]!);
  }
  async createOffer(account: Address, o: {
    token: Address; amount: bigint; zecKeyHash: Hex; price: bigint; minZat: bigint; maxZat: bigint; confirmations: number; bond: bigint;
  }): Promise<void> {
    const native = o.token === zeroAddress;
    if (!native) {
      const allowed = await this.pub.readContract({ address: o.token, abi: erc20, functionName: 'allowance', args: [account, this.d.market] });
      if (allowed < o.amount) await this.write(account, o.token, erc20, 'approve', [this.d.market, o.amount]);
    }
    await this.write(
      account, this.d.market, zelayMarketAbi, 'createOffer',
      [o.token, native ? 0n : o.amount, o.zecKeyHash, o.price, o.minZat, o.maxZat, o.confirmations, o.bond], native ? o.amount : 0n,
    );
  }
  async closeOffer(account: Address, id: bigint): Promise<void> {
    await this.write(account, this.d.market, zelayMarketAbi, 'closeOffer', [id]);
  }
}

const LOCAL_CHAIN = 31337; // anvil only makes a block when there is a transaction

export const quote = (f: Offer, zat: bigint): bigint => (f.price * zat) / ZAT;

/** False once an offer is closed or has less left than its smallest payment. */
export const onSale = (f: Offer): boolean => !f.closed && f.readable && quote(f, f.minZat) > 0n && quote(f, f.minZat) <= f.available;

/** Best price first among offers that can fill the amount. */
export const bestOffer = (offers: Offer[], zat: bigint, token: Address): Offer | undefined =>
  offers
    .filter((f) => !f.closed && zat >= f.minZat && zat <= f.maxZat && quote(f, zat) <= f.available && f.token === token)
    .sort((a, b) => (a.price < b.price ? 1 : a.price > b.price ? -1 : 0))[0];

/** At most six significant decimals, never rounded up. */
export function show(v: bigint, decimals: number, max = 6): string {
  const [int, frac = ''] = formatUnits(v, decimals).split('.');
  const cut = frac.slice(0, max).replace(/0+$/, '');
  return cut ? `${int}.${cut}` : int!;
}

export function message(e: unknown): string {
  const x = e as { shortMessage?: string; message?: string; code?: number; walk?: (f: (e: unknown) => boolean) => { data?: { errorName?: string } } | null };
  const name = x.walk?.((c) => typeof c === 'object' && c !== null && 'data' in c)?.data?.errorName;
  const known: Record<string, string> = {
    NotEnoughLiquidity: 'Someone reserved this first. Try a smaller amount.',
    OfferIsClosed: 'The seller has closed this offer.',
    OutOfRange: 'This amount is outside the seller’s limits.',
    WrongBond: 'The deposit changed. Reload the page and try again.',
  };
  if (name && known[name]) return known[name];
  if (/User rejected|denied/i.test(x.shortMessage ?? x.message ?? '')) return 'You declined the request in your wallet.';
  return (x.shortMessage ?? x.message ?? String(e)).split('\n')[0]!;
}
