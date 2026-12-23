/**
 * Saves recent headers and a few blocks from the live Zcash networks, for tests against real data:
 *   node tools/fetch-live.ts <mainnet|testnet> <output.json>
 * Starts at the relayer's checkpoint and keeps the newest headers, enough for the contract's window plus 60.
 */
import { writeFileSync } from 'node:fs';
import { bytesToHex, hexToBytes, toDisplay, type BlockHeader } from '../packages/zcash/src/index.ts';
import { ANCHOR, PARAMS } from '../relayer/src/deploy.ts';
import { findPeer } from '../relayer/src/p2p.ts';

const AFTER = 60;
const BLOCKS = 4;

const [net, out] = process.argv.slice(2);
if ((net !== 'mainnet' && net !== 'testnet') || !out) throw new Error('usage: node tools/fetch-live.ts <mainnet|testnet> <output.json>');

const keep = PARAMS[net].window + 11 + AFTER;
const peer = await findPeer(net);
let from = hexToBytes(ANCHOR[net].hash).reverse();
let height = ANCHOR[net].height;
let recent: BlockHeader[] = [];
for (;;) {
  const next = await peer.headers([from]);
  if (next.length === 0) break;
  for (const h of next) {
    if (bytesToHex(h.prev) !== bytesToHex(from)) throw new Error('headers out of order');
    from = h.hash;
  }
  height += next.length;
  recent = [...recent, ...next].slice(-keep);
}
const blocks: string[] = [];
for (const h of recent.slice(-BLOCKS)) blocks.push(bytesToHex(await peer.rawBlock(h.hash)));
peer.close();
writeFileSync(out, JSON.stringify({
  network: net, firstHeight: height - recent.length + 1, tip: toDisplay(from),
  headers: recent.map((h) => bytesToHex(h.raw)), blocks,
}) + '\n');
console.log(`${recent.length} headers up to ${height}, ${blocks.length} blocks`);
