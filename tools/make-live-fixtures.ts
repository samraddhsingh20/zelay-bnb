/**
 * Turns the output of fetch-live.ts into a Foundry fixture: a starting point and the 60 real headers after it.
 * Also checks every transaction of the saved blocks against their Merkle roots.
 *   node tools/make-live-fixtures.ts <live.json.gz> <contracts/test/fixtures/live_x.json>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { buildProof, bytesToHex, hexToBytes, merkleRoot, parseBlock, parseHeader, toDisplay } from '../packages/zcash/src/index.ts';
import { PARAMS } from '../relayer/src/deploy.ts';

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error('usage: node tools/make-live-fixtures.ts <live.json.gz> <fixture.json>');
const live = JSON.parse(gunzipSync(readFileSync(from)).toString()) as {
  network: 'mainnet' | 'testnet'; firstHeight: number; headers: string[]; blocks: string[];
};
const p = PARAMS[live.network];
const span = p.window + 11;
const headers = live.headers.map((h) => parseHeader(hexToBytes(h)));
const before = headers.slice(0, span);
const after = headers.slice(span);

const versions: Record<number, number> = {};
let transactions = 0;
const proofs = live.blocks.map((raw) => {
  const block = parseBlock(hexToBytes(raw));
  const root = merkleRoot(block.txs.map((t) => t.txid));
  if (bytesToHex(root) !== bytesToHex(block.header.merkleRoot)) throw new Error('Merkle root differs');
  transactions += block.txs.length;
  for (const t of block.txs) versions[t.version] = (versions[t.version] ?? 0) + 1;
  // the last transaction of a kind the contract can prove
  const index = block.txs.findLastIndex((t) => t.version >= 5);
  if (index < 0) return undefined;
  const q = buildProof(block, index);
  return { q, txid: block.txs[index]!.txid, version: block.txs[index]!.version };
}).filter((x) => x !== undefined);
console.log(`${live.network}: ${headers.length} headers, ${transactions} transactions, versions ${JSON.stringify(versions)}`);

const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
writeFileSync(to, JSON.stringify({
  network: live.network,
  powLimit: `0x${p.powLimit.toString(16)}`, window: p.window, spacing: p.spacing, minDifficultyGap: p.minDifficultyGap,
  checkpointHeight: live.firstHeight + span - 1,
  checkpointHashes: before.map((h) => hex(h.hash)),
  checkpointTimeBits: before.map((h) => ((BigInt(h.time) << 32n) | BigInt(h.bits)).toString()),
  headers: hex(Uint8Array.from(after.flatMap((h) => [...h.raw]))),
  tip: hex(after.at(-1)!.hash), tipDisplay: toDisplay(after.at(-1)!.hash), tipTime: after.at(-1)!.time,
  proofs: proofs.map(({ q, txid, version }) => ({
    version, txid: hex(txid), blockHeader: hex(q.blockHeader), txIndex: Number(q.txIndex), merklePath: q.merklePath.map(hex),
    txHeader: hex(q.txHeader), prevoutsDigest: hex(q.prevoutsDigest), sequenceDigest: hex(q.sequenceDigest),
    outputs: hex(q.outputs), transparentTail: hex(q.transparentTail), rest: hex(q.rest),
  })),
}) + '\n');
