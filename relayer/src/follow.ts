import { bytesToHex, hexToBytes, type BlockHeader } from '@zelay/zcash';
import { findPeer, type NetName, type Peer } from './p2p.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TRIES = 12; // in a row without a new header
const STALE = 45 * 60; // seconds: a node whose newest block is older than this is behind

export interface Followed { height: number; headers: BlockHeader[] }

/**
 * Follows the headers after a known block to the tip and returns the newest `keep` of them. Public nodes often
 * hang up, so when one drops this goes on from the last header with another node.
 */
export async function followHeaders(
  net: NetName, start: { height: number; hash: string }, keep: number,
  o: { connect?: () => Promise<Pick<Peer, 'headers' | 'close'>>; pauseMs?: number; now?: () => number } = {},
): Promise<Followed> {
  const connect = o.connect ?? (() => findPeer(net));
  const now = o.now ?? (() => Date.now() / 1000);
  let height = start.height;
  let from = hexToBytes(start.hash).reverse();
  let recent: BlockHeader[] = [];
  for (let failures = 0; ;) {
    let peer: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      peer = await connect();
      for (;;) {
        const next = await peer.headers([from]);
        if (next.length === 0) break;
        let last = from;
        for (const h of next) {
          if (bytesToHex(h.prev) !== bytesToHex(last)) throw new Error('node sent headers out of order');
          last = h.hash;
        }
        from = last;
        height += next.length;
        recent = [...recent, ...next].slice(-keep);
        failures = 0;
      }
      const tip = recent.at(-1);
      if (!tip || now() - tip.time > STALE) throw new Error('node is behind');
      return { height, headers: recent };
    } catch (e) {
      if (++failures >= TRIES) throw e;
      console.log(`at height ${height}: ${(e as Error).message.split('\n')[0]}, trying another node`);
      await sleep(o.pauseMs ?? 5_000);
    } finally {
      peer?.close();
    }
  }
}
