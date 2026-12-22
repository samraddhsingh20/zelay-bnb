import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  Reader, bytesToHex, collect, conventionalFee, decodeKey, encodeKey, hexToBytes, keyHashOf, newKey, parseTx, redeemScript,
  sighashAll, type SighashInput,
} from '../src/index.ts';

test('signature digests match the official ZIP 244 vectors', () => {
  const vectors = JSON.parse(readFileSync(new URL('./fixtures/sighash_vectors.json', import.meta.url), 'utf8'));
  assert.ok(vectors.length > 0);
  for (const v of vectors) {
    const d = parseTx(v.tx).digests!;
    const r = new Reader(hexToBytes(v.tx), 20);
    const inputs: SighashInput[] = Array.from({ length: r.compact() }, (_, i) => {
      const prevout = r.bytes(36);
      r.bytes(r.compact());
      return { prevout, sequence: r.bytes(4), value: BigInt(v.amounts[i]), script: hexToBytes(v.scripts[i]) };
    });
    const got = sighashAll({ header: d.txHeader, inputs, outputs: d.outputs, rest: d.rest }, v.input);
    assert.equal(bytesToHex(got), v.all);
  }
});

test('collecting builds a well-formed transaction and pays the ZIP 317 fee', () => {
  const key = newKey();
  const script = (orderId: bigint) => redeemScript({
    chainId: 97n, market: `0x${'ab'.repeat(20)}`, orderId, recipient: `0x${'cd'.repeat(20)}`, zecKeyHash: keyHashOf(key),
  });
  const coins = [1n, 2n, 3n].map((i) => ({ txid: new Uint8Array(32).fill(Number(i)), index: 0, value: 1_000_000n * i, redeemScript: script(i) }));
  const { raw, fee, sent } = collect(coins, key, keyHashOf(key), 0x42e13092);
  const tx = parseTx(raw);
  assert.equal(tx.outputs[0]!.value, sent);
  assert.equal(sent + fee, 6_000_000n);
  assert.ok(fee >= conventionalFee(raw.length - 60));
  assert.throws(() => collect(coins, newKey(), keyHashOf(key), 0x42e13092), /does not own/);
});

test('private keys round trip', () => {
  const key = newKey();
  assert.deepEqual(decodeKey(encodeKey(key, 'testnet'), 'testnet'), key);
  assert.throws(() => decodeKey(encodeKey(key, 'mainnet'), 'testnet'));
});
