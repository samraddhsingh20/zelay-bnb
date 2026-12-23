/**
 * Keeps the light client on BNB Chain up to date and settles paid orders.
 *   node src/relay.ts <deployment.json> [--once]
 * Anyone can run it. It holds no user funds and cannot change who gets paid.
 */
import { zcashHeaderChainAbi, zelayMarketAbi } from '@zelay/contracts';
import { buildProof, concatBytes, findPayments, type Block } from '@zelay/zcash';
import type { Hex } from 'viem';
import { bytes, clients, hex, loadDeployment, proofArgs, requireKey, type Clients, type Deployment } from './chain.ts';
import { findPeer, type Peer } from './p2p.ts';

const BATCH = 20; // headers per transaction, well under BNB Chain's gas cap per transaction
// Each transaction has a fixed cost of about 640,000 gas, so waiting for several headers saves most of it.
const ACTIVE_WAIT = 5; // headers to wait for while an order is open, about two minutes
const POLL_MS = 15_000;
const PAY_WINDOW = 2 * 3600;
const RELEASE_AFTER = 4 * 3600;

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

async function send(c: Clients, label: string, simulate: () => Promise<{ request: unknown }>): Promise<void> {
  const { request } = await simulate(); // reverts here cost nothing
  const hash = await c.wallet.writeContract(request as Parameters<typeof c.wallet.writeContract>[0]);
  const r = await c.pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${label} reverted: ${hash}`);
  log(label, hash, `gas ${r.gasUsed}`);
}

/** Hashes a peer can start from: the tip, then older blocks at growing distances. */
export async function locator(c: Clients, d: Deployment): Promise<Uint8Array[]> {
  const read = { address: d.headerChain, abi: zcashHeaderChainAbi } as const;
  const tip = Number(await c.pub.readContract({ ...read, functionName: 'tipHeight' }));
  const first = Number(await c.pub.readContract({ ...read, functionName: 'checkpointHeight' }));
  const heights: number[] = [];
  for (let back = 0; tip - back > first; back = back < 5 ? back + 1 : back * 2) heights.push(tip - back);
  heights.push(first);
  const hashes = await Promise.all(
    heights.map((h) => c.pub.readContract({ ...read, functionName: 'canonical', args: [BigInt(h)] })),
  );
  return hashes.map(bytes);
}

/** Submits new headers, unless there are fewer than `min`. */
export async function syncHeaders(c: Clients, d: Deployment, peer: Peer, min = 1): Promise<number> {
  let total = 0;
  let from = await locator(c, d);
  for (;;) {
    const headers = await peer.headers(from);
    if (headers.length === 0 || (total === 0 && headers.length < min)) return total;
    for (let i = 0; i < headers.length; i += BATCH) {
      const batch = headers.slice(i, i + BATCH);
      await send(c, `submitted ${batch.length} headers`, () =>
        c.pub.simulateContract({
          account: c.account, address: d.headerChain, abi: zcashHeaderChainAbi, functionName: 'submit',
          args: [hex(concatBytes(...batch.map((h) => h.raw)))],
        }));
    }
    total += headers.length;
    from = [headers.at(-1)!.hash];
  }
}

/** One order that cannot go through, such as one whose recipient refuses BNB, must not stop the rest. */
async function attempt(label: string, step: () => Promise<void>): Promise<boolean> {
  try {
    await step();
    return true;
  } catch (e) {
    log(`${label} failed:`, (e as Error).message.split('\n')[0]);
    return false;
  }
}

/** Blocks already searched and headers already read. Neither can change, so each is fetched once per run. */
const cache = new Map<string, Block>();
const lineage = new Map<Hex, { height: number; time: number; parent: Hex }>();

async function header(c: Clients, d: Deployment, hash: Hex): Promise<{ height: number; time: number; parent: Hex }> {
  const known = lineage.get(hash);
  if (known) return known;
  const chain = { address: d.headerChain, abi: zcashHeaderChainAbi, args: [hash] } as const;
  const [[, height, time], parent] = await Promise.all([
    c.pub.readContract({ ...chain, functionName: 'headers' }),
    c.pub.readContract({ ...chain, functionName: 'parentOf' }),
  ]);
  const h = { height, time, parent };
  if (time !== 0) lineage.set(hash, h);
  return h;
}

interface OpenOrder { id: bigint; since: number; scriptHash: Uint8Array; confirmations: number }

/** Orders of the last day that can still be settled, newest first. Releases the expired ones. */
export async function openOrders(c: Clients, d: Deployment): Promise<OpenOrder[]> {
  const market = { address: d.market, abi: zelayMarketAbi } as const;
  const now = Number((await c.pub.getBlock()).timestamp);
  const count = await c.pub.readContract({ ...market, functionName: 'orderCount' });

  const open: OpenOrder[] = [];
  for (let id = count - 1n; id >= 0n; id--) {
    const o = await c.pub.readContract({ ...market, functionName: 'orders', args: [id] });
    const since = o.payBy - PAY_WINDOW;
    if (since < now - 86_400) break; // older orders need a manual `settle`
    if (o.status !== 1 && o.status !== 2) continue;
    const offer = await c.pub.readContract({ ...market, functionName: 'offers', args: [o.offerId] });
    open.push({ id, since, scriptHash: bytes(o.scriptHash), confirmations: offer.confirmations });
    if (o.status === 1 && now > o.payBy + RELEASE_AFTER + 60) {
      await attempt(`release of order ${id}`, () => send(c, `released order ${id}`, () =>
        c.pub.simulateContract({ account: c.account, ...market, functionName: 'release', args: [id] })));
    }
  }
  return open;
}

export async function settleOrders(c: Clients, d: Deployment, peer: Peer, orders?: OpenOrder[]): Promise<number> {
  const market = { address: d.market, abi: zelayMarketAbi } as const;
  const chain = { address: d.headerChain, abi: zcashHeaderChainAbi } as const;
  const open = orders ?? (await openOrders(c, d));
  if (open.length === 0) return 0;

  let settled = 0;
  const oldest = Math.min(...open.map((o) => o.since)) - 600; // miners' clocks may run behind
  const first = await c.pub.readContract({ ...chain, functionName: 'checkpointHeight' });
  let hash = await c.pub.readContract({ ...chain, functionName: 'tip' });
  for (let depth = 1; ; depth++) {
    const { height, time, parent } = await header(c, d, hash);
    if (height <= first || time < oldest) break; // nothing before the checkpoint can be proven
    const wanted = open.filter((o) => depth >= o.confirmations && time >= o.since - 600);
    if (wanted.length > 0) {
      const key = hash.slice(2);
      const block = cache.get(key) ?? (await peer.block(bytes(hash)));
      cache.set(key, block);
      for (const o of wanted) {
        for (const i of findPayments(block, o.scriptHash)) {
          const used = await c.pub.readContract({
            ...market, functionName: 'usedTx', args: [o.id, hex(block.txs[i]!.txid)],
          });
          if (used) continue;
          const done = await attempt(`settlement of order ${o.id}`, () => send(c, `settled order ${o.id}`, () =>
            c.pub.simulateContract({
              account: c.account, ...market, functionName: 'settle', args: [o.id, proofArgs(buildProof(block, i))],
            })));
          if (done) settled++;
        }
      }
    }
    hash = parent;
  }
  return settled;
}

async function main(): Promise<void> {
  requireKey();
  const [path, flag] = process.argv.slice(2);
  if (!path) throw new Error('usage: node src/relay.ts <deployment.json> [--once]');
  const d = loadDeployment(path);
  const c = clients(d.bnbChainId);
  for (;;) {
    let peer: Peer | undefined;
    try {
      peer = await findPeer(d.zcashNetwork);
      log(`connected to Zcash peer ${peer.name} at height ${peer.startHeight}`);
      do {
        const orders = await openOrders(c, d);
        await syncHeaders(c, d, peer, flag === '--once' ? 1 : orders.length > 0 ? ACTIVE_WAIT : BATCH);
        await settleOrders(c, d, peer, orders);
        if (flag !== '--once') await new Promise((r) => setTimeout(r, POLL_MS));
      } while (flag !== '--once');
      return;
    } catch (e) {
      log('error:', (e as Error).message.split('\n')[0]);
      if (flag === '--once') throw e;
      await new Promise((r) => setTimeout(r, POLL_MS)); // then try another peer
    } finally {
      peer?.close();
    }
  }
}

if (import.meta.main) await main().catch((e) => { console.error(e); process.exit(1); });
