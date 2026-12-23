/**
 * Saves recent headers and a few blocks from the live Zcash networks, for tests against real data:
 *   node tools/fetch-live.ts <mainnet|testnet> <output.json>
 * Starts at the relayer's checkpoint and keeps the newest headers, enough for the contract's window plus 60.
 */
import { writeFileSync } from 'node:fs';
import { bytesToHex, toDisplay } from '../packages/zcash/src/index.ts';
import { ANCHOR, PARAMS } from '../relayer/src/deploy.ts';
import { followHeaders } from '../relayer/src/follow.ts';
import { findPeer, type Peer } from '../relayer/src/p2p.ts';

const AFTER = 60;
const BLOCKS = 4;

const [net, out] = process.argv.slice(2);
if ((net !== 'mainnet' && net !== 'testnet') || !out) throw new Error('usage: node tools/fetch-live.ts <mainnet|testnet> <output.json>');

const keep = PARAMS[net].window + 11 + AFTER;
const { height, headers: recent } = await followHeaders(net, ANCHOR[net], keep);
const blocks: string[] = [];
for (const h of recent.slice(-BLOCKS)) {
  for (let tries = 1; ; tries++) {
    let peer: Peer | undefined;
    try {
      peer = await findPeer(net);
      blocks.push(bytesToHex(await peer.rawBlock(h.hash)));
      break;
    } catch (e) {
      if (tries === 12) throw e;
      await new Promise((r) => setTimeout(r, 5_000));
    } finally {
      peer?.close();
    }
  }
}
writeFileSync(out, JSON.stringify({
  network: net, firstHeight: height - recent.length + 1, tip: toDisplay(recent.at(-1)!.hash),
  headers: recent.map((h) => bytesToHex(h.raw)), blocks,
}) + '\n');
console.log(`${recent.length} headers up to ${height}, ${blocks.length} blocks`);
