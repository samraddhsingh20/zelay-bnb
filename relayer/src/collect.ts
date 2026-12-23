/**
 * For sellers: moves the ZEC that buyers paid to your own address.
 *   node src/collect.ts key <mainnet|testnet> <new.key>                  make a key and show its address
 *   node src/collect.ts <deployment.json> <file.key> <t1/tm address> [order ids]
 * Payments sit at one address per order, and any Zcash wallet sees them, but only this script knows how to
 * sign for them. It finds them through the market's events and sends one transaction to the Zcash network.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { decodeFunctionData, type Hex } from 'viem';
import { zcashHeaderChainAbi, zelayMarketAbi } from '@zelay/contracts';
import {
  Reader, collect, decodeKey, encodeKey, hash160, keyHashFromAddress, keyHashOf, newKey, p2pkhAddress, p2shScript,
  parseTx, toDisplay, type Coin, type ZcashNetwork,
} from '@zelay/zcash';
import { bytes, clients, hex, loadDeployment, type Clients, type Deployment } from './chain.ts';
import { findPeer, type Peer } from './p2p.ts';

const LOG_RANGE = 40_000n; // public RPC nodes cap how many blocks one log query covers

/** Every proven payment to this key, optionally only for some orders. */
export async function findCoins(c: Clients, d: Deployment, keyHash: Uint8Array, only?: bigint[]): Promise<Coin[]> {
  const market = { address: d.market, abi: zelayMarketAbi } as const;
  const coins: Coin[] = [];
  const head = await c.pub.getBlockNumber({ cacheTime: 0 });
  for (let from = BigInt(d.deployBlock); from <= head; from += LOG_RANGE) {
    const to = from + LOG_RANGE - 1n < head ? from + LOG_RANGE - 1n : head;
    const logs = await c.pub.getContractEvents({
      ...market, eventName: 'OrderPaid', args: only ? { orderId: only } : {}, fromBlock: from, toBlock: to, strict: true,
    });
    for (const { args, transactionHash } of logs) {
      const order = await c.pub.readContract({ ...market, functionName: 'orders', args: [args.orderId] });
      const offer = await c.pub.readContract({ ...market, functionName: 'offers', args: [order.offerId] });
      if (offer.zecKeyHash !== hex(keyHash)) continue;

      const redeemScript = bytes(await c.pub.readContract({ ...market, functionName: 'redeemScript', args: [args.orderId] }));
      const script = hex(p2shScript(hash160(redeemScript)));
      const { to: target, input } = await c.pub.getTransaction({ hash: transactionHash });
      const call = target?.toLowerCase() === d.market.toLowerCase() ? decodeFunctionData({ abi: zelayMarketAbi, data: input }) : undefined;
      if (call?.functionName !== 'settle') {
        console.warn(`order ${args.orderId}: settled through another contract, skipped (${transactionHash})`);
        continue;
      }
      const r = new Reader(bytes(call.args[1].outputs));
      for (let index = 0; r.pos < r.buf.length; index++) {
        const value = r.u64();
        if (hex(r.bytes(r.compact())) === script) coins.push({ txid: bytes(args.zcashTxid), index, value, redeemScript });
      }
    }
  }
  return coins;
}

/** Sends the payments to `toKeyHash` and waits until a block includes the transaction. */
export async function collectCoins(
  c: Clients, d: Deployment, peer: Peer, coins: Coin[], secretKey: Uint8Array, toKeyHash: Uint8Array, timeout = 600_000,
): Promise<{ txid: Uint8Array; sent: bigint; fee: bigint }> {
  const tip = bytes(await c.pub.readContract({ address: d.headerChain, abi: zcashHeaderChainAbi, functionName: 'tip' }));
  let last = tip;
  const advance = async (): Promise<Uint8Array[]> => {
    const next: Uint8Array[] = [];
    for (;;) {
      const headers = await peer.headers([last]);
      if (headers.length === 0) return next;
      next.push(...headers.map((h) => h.hash));
      last = headers.at(-1)!.hash;
    }
  };
  await advance();
  // Signatures name the network upgrade in force, which the newest block's first transaction shows.
  const latest = (await peer.block(last)).txs[0]!.digests!;
  const branchId = new Reader(latest.txHeader, 8).u32();

  const { raw, sent, fee } = collect(coins, secretKey, toKeyHash, branchId);
  const { txid } = parseTx(raw);
  console.log(`sending ${toDisplay(txid)}`);
  peer.sendTransaction(raw);
  for (const end = Date.now() + timeout; Date.now() < end; await new Promise((r) => setTimeout(r, Math.min(10_000, timeout / 20)))) {
    for (const hash of await advance()) {
      if ((await peer.block(hash)).txs.some((t) => hex(t.txid) === hex(txid))) return { txid, sent, fee };
    }
  }
  throw new Error(
    `${toDisplay(txid)} is not in a block yet. Look it up in a block explorer before trying again. ` +
    'If it is unknown there, one of the payments was probably collected before: name only the new order ids.',
  );
}

const zec = (zat: bigint): string => (Number(zat) / 1e8).toFixed(8);

async function main(): Promise<void> {
  const [first, second, third, ids] = process.argv.slice(2);
  if (first === 'key' && (second === 'mainnet' || second === 'testnet') && third) {
    const key = newKey();
    writeFileSync(third, encodeKey(key, second) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(`address ${p2pkhAddress(keyHashOf(key), second)}\nThe private key is in ${third}. Whoever has it can take the ZEC, so back it up and keep it secret.`);
    return;
  }
  if (!first || !second || !third) {
    throw new Error('usage: node src/collect.ts key <mainnet|testnet> <new.key>\n       node src/collect.ts <deployment.json> <file.key> <address> [1,2,3]');
  }
  const d = loadDeployment(first);
  const net: ZcashNetwork = d.zcashNetwork === 'mainnet' ? 'mainnet' : 'testnet';
  const key = decodeKey(readFileSync(second, 'utf8'), net);
  const to = keyHashFromAddress(third, net);
  const c = clients(d.bnbChainId);
  const coins = await findCoins(c, d, keyHashOf(key), ids?.split(',').map(BigInt));
  if (coins.length === 0) return console.log('no payments to collect');
  console.log(`${coins.length} payments, ${zec(coins.reduce((s, x) => s + x.value, 0n))} ZEC`);
  const peer = await findPeer(d.zcashNetwork);
  try {
    const { sent, fee } = await collectCoins(c, d, peer, coins, key, to);
    console.log(`collected ${zec(sent)} ZEC at ${third}, fee ${zec(fee)}`);
  } finally {
    peer.close();
  }
}

if (import.meta.main) await main().catch((e) => { console.error((e as Error).message); process.exit(1); });
