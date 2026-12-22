/** Mines the chain used by contracts/test. Run: node tools/make-fixtures.ts */
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { HEADER_LENGTH, buildProof, bytesToHex, concatBytes, parseBlock, parseTx } from '../packages/zcash/src/index.ts';
import { DEVNET, Devnet, Miner, checkpoint, expectedBits, fillerTx, paymentTx, toCompact, type Link } from './devnet.ts';

const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
const headersOf = (blocks: Uint8Array[]) => hex(concatBytes(...blocks.map((b) => b.slice(0, HEADER_LENGTH))));
const miner = new Miner();
const start = checkpoint(1_800_000_000);
const scriptHash = new Uint8Array(20).fill(0x5a);

// Main chain: uneven block times move the difficulty. Block 3 holds the payments.
const main = new Devnet(start, miner);
const gaps = [25, 3, 60, 25, 10, 200, 25, 25, 1, 40, 25, 25];
const pay = paymentTx(scriptHash, 50_000_000n);
const payTransparent = paymentTx(scriptHash, 70_000_000n, false);
for (const [i, gap] of gaps.entries()) {
  await main.add(i === 2 ? [fillerTx(), pay, fillerTx(), payTransparent, fillerTx()] : [fillerTx()], gap);
}
// Fork from block 2 that ends up longer than the first 6 main blocks.
const fork = new Devnet([...start, ...main.links.slice(start.length, start.length + 2)], miner);
for (let i = 0; i < 6; i++) await fork.add();
// Right proof of work, wrong nBits.
const easy = await miner.mine({ prev: start.at(-1)!.hash, time: start.at(-1)!.time + 25, bits: 0x207ffff0, txs: [fillerTx()] });
miner.stop();

const block = parseBlock(main.blocks[2]!);
const proof = (i: number) => {
  const p = buildProof(block, i);
  return {
    blockHeader: hex(p.blockHeader), txIndex: p.txIndex, merklePath: p.merklePath.map(hex), txHeader: hex(p.txHeader),
    prevoutsDigest: hex(p.prevoutsDigest), sequenceDigest: hex(p.sequenceDigest), outputs: hex(p.outputs),
    transparentTail: hex(p.transparentTail), rest: hex(p.rest),
    txid: hex(block.txs[i]!.txid),
  };
};

// Difficulty rule on random histories with Zcash's own parameters after NU7.
const real = { powLimit: (1n << 243n) - 1n, window: 102, spacing: 25 };
const cases = Array.from({ length: 60 }, (_, k) => {
  let t = 1_800_000_000;
  const links: Link[] = Array.from({ length: 113 }, () => {
    t += Math.floor(Math.random() * [20, 50, 120, 400][k % 4]!) - 3;
    const target = (real.powLimit >> BigInt([0, 1, 20, 40][(k >> 2) % 4]!)) * BigInt(500 + Math.floor(Math.random() * 500)) / 1000n;
    return { hash: randomBytes(32), time: t, bits: toCompact(target) };
  });
  return { times: links.map((l) => l.time), bits: links.map((l) => l.bits), expected: expectedBits(links, real) };
});

writeFileSync(
  new URL('../contracts/test/fixtures/devnet.json', import.meta.url),
  JSON.stringify({
    powLimit: `0x${DEVNET.powLimit.toString(16)}`,
    checkpointHashes: start.map((l) => hex(l.hash)),
    checkpointTimeBits: start.map((l) => `0x${((BigInt(l.time) << 32n) | BigInt(l.bits)).toString(16)}`),
    main: headersOf(main.blocks), fork: headersOf(fork.blocks), easy: headersOf([easy]),
    scriptHash: hex(scriptHash), pay: proof(1), payTransparent: proof(3), filler: proof(4),
  }, null, 1),
);
writeFileSync(
  new URL('../contracts/test/fixtures/difficulty.json', import.meta.url),
  JSON.stringify({
    powLimit: `0x${real.powLimit.toString(16)}`, times: cases.map((c) => c.times), bits: cases.map((c) => c.bits),
    expected: cases.map((c) => c.expected),
  }),
);
// Official v5, v6 and v7 test vectors, cut into proof parts.
const vectors = JSON.parse(readFileSync(new URL('../packages/zcash/test/fixtures/tx_vectors.json', import.meta.url), 'utf8'));
const parts = [...vectors.v5, ...vectors.v6, ...vectors.v7].flatMap((v: { tx: string; txid: string }) => {
  const d = parseTx(v.tx).digests;
  return d ? [{ ...Object.fromEntries(Object.entries(d).map(([k, x]) => [k, hex(x)])), txid: `0x${v.txid}` }] : [];
});
const column = (k: string) => parts.map((p) => (p as Record<string, string>)[k]);
writeFileSync(
  new URL('../contracts/test/fixtures/tx_vectors.json', import.meta.url),
  JSON.stringify(Object.fromEntries(
    ['txHeader', 'prevoutsDigest', 'sequenceDigest', 'outputs', 'transparentTail', 'rest', 'txid'].map((k) => [k, column(k)]),
  )),
);
console.log('vectors', parts.length, 'mined', main.blocks.length + fork.blocks.length + 1, 'blocks');
