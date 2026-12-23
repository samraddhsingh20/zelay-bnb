import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zeroAddress, type Address } from 'viem';
import { bestOffer, onSale, tokenName, type Offer } from '../src/chain.ts';

const FAKE: Address = '0x663F3ad617193148711d28f5334eE4Ed07016602';
const offer = (o: Partial<Offer>): Offer => ({
  id: 0n, seller: zeroAddress, token: zeroAddress, zecKeyHash: '0x', available: 10n ** 19n, price: 10n ** 17n,
  minZat: 1_000_000n, maxZat: 500_000_000n, confirmations: 10, bond: 0n, closed: false, symbol: 'tBNB', decimals: 18, readable: true, ...o,
});

test('a token cannot pass for BNB, whatever its name', () => {
  for (const name of ['BNB', 'tBNB', ' bnb ', 'B\u200bNB', 'WBNB']) assert.equal(tokenName(name, FAKE), 'token 0x663F…6602');
  assert.equal(tokenName('', FAKE), 'token 0x663F…6602');
  assert.equal(tokenName('USDT', FAKE), 'USDT');
  assert.equal(tokenName('A'.repeat(500), FAKE).length, 12);
});

test('a better price in another token is never mixed in', () => {
  const real = offer({ id: 1n });
  const fake = offer({ id: 2n, token: FAKE, price: 10n ** 20n, available: 10n ** 24n });
  assert.equal(bestOffer([fake, real], 50_000_000n, zeroAddress)?.id, 1n);
  assert.equal(bestOffer([fake, real], 50_000_000n, FAKE)?.id, 2n);
});

test('empty, closed and unreadable offers are not on sale', () => {
  assert.ok(onSale(offer({})));
  assert.ok(!onSale(offer({ available: 1n })));
  assert.ok(!onSale(offer({ closed: true })));
  assert.ok(!onSale(offer({ readable: false })));
});
