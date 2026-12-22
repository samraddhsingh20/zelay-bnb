import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildProof, bytesToHex, hexToBytes, keyHashFromAddress, merkleRoot, p2pkhAddress, p2shAddress, parseBlock, parseTx,
  toDisplay, txidFromDigests,
} from '../src/index.ts';

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const vectors = load('tx_vectors.json');
const blocks: Record<string, string> = load('real_blocks.json');

test('v5 transaction ids match the official ZIP 244 vectors', () => {
  for (const v of vectors.v5) assert.equal(bytesToHex(parseTx(v.tx).txid), v.txid);
});

test('v6 transaction ids match the official ZIP 229 vectors', () => {
  for (const v of vectors.v6) assert.equal(bytesToHex(parseTx(v.tx).txid), v.txid, v.name);
});

test('v7 transaction ids match the official ZIP 248 vectors', () => {
  for (const v of vectors.v7) assert.equal(bytesToHex(parseTx(v.tx).txid), v.txid, v.name);
});

test('real blocks parse and match their merkle roots', () => {
  let v5 = 0;
  for (const [name, hex] of Object.entries(blocks)) {
    const b = parseBlock(hexToBytes(hex)); // throws on a merkle mismatch
    b.txs.forEach((t, i) => {
      if (!t.digests) return;
      v5++;
      const p = buildProof(b, i);
      assert.deepEqual(txidFromDigests(p), t.txid, name);
      assert.ok(p.merklePath.length <= 4);
    });
  }
  assert.ok(v5 > 5, `expected several v5 transactions, got ${v5}`);
});

test('odd merkle levels repeat the last hash', () => {
  const a = new Uint8Array(32).fill(1);
  assert.equal(toDisplay(merkleRoot([a, a, a])), toDisplay(merkleRoot([a, a, a, a])));
});

test('addresses round trip and reject the wrong network', () => {
  const h = hexToBytes('00112233445566778899aabbccddeeff00112233');
  assert.match(p2pkhAddress(h, 'mainnet'), /^t1/);
  assert.match(p2pkhAddress(h, 'testnet'), /^tm/);
  assert.match(p2shAddress(h, 'mainnet'), /^t3/);
  assert.match(p2shAddress(h, 'testnet'), /^t2/);
  assert.deepEqual(keyHashFromAddress(p2pkhAddress(h, 'testnet'), 'testnet'), h);
  assert.throws(() => keyHashFromAddress(p2pkhAddress(h, 'mainnet'), 'testnet'));
  assert.throws(() => keyHashFromAddress(p2pkhAddress(h, 'mainnet').slice(0, -1) + 'z', 'mainnet'));
});
