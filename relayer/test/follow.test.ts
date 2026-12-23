import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, type BlockHeader } from '@zelay/zcash';
import { followHeaders } from '../src/follow.ts';

const id = (n: number) => new Uint8Array(32).fill(n);
const chain = Array.from({ length: 50 }, (_, i) => ({ prev: id(i), hash: id(i + 1), time: 1_000 + i * 25 }) as BlockHeader);
const start = { height: 100, hash: bytesToHex(id(0)) };
const after = (from: Uint8Array, n: number, end = chain.length) => chain.slice(from[0], Math.min(from[0]! + n, end));
const options = { pauseMs: 0, now: () => chain.at(-1)!.time };

test('goes on with another node when one hangs up, lies or is behind', async () => {
  let peers = 0;
  let closed = 0;
  const connect = async () => {
    const kind = peers++;
    if (kind === 0) throw new Error('nobody answered');
    let calls = 0;
    return {
      close: () => { closed++; },
      headers: async ([from]: Uint8Array[]) => {
        if (kind === 1 && calls++ === 2) throw new Error('peer closed the connection');
        if (kind === 2) return [chain[40]!];
        return after(from!, 7, kind === 3 ? 30 : 50);
      },
    };
  };
  const r = await followHeaders('testnet', start, 20, { ...options, now: () => chain.at(-1)!.time + 2_300, connect });
  assert.equal(r.height, 150);
  assert.deepEqual(r.headers, chain.slice(-20));
  assert.equal(peers, 5);
  assert.equal(closed, 4);
});

test('gives up when no node helps', async () => {
  await assert.rejects(followHeaders('testnet', start, 20, { ...options, connect: async () => { throw new Error('down'); } }), /down/);
});
