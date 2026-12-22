import { concatBytes, dsha, hash160 } from './bytes.ts';
import { keccak_256 } from '@noble/hashes/sha3';
import { hexToBytes } from './bytes.ts';

export type ZcashNetwork = 'mainnet' | 'testnet';

const PREFIX = {
  mainnet: { p2pkh: [0x1c, 0xb8], p2sh: [0x1c, 0xbd] },
  testnet: { p2pkh: [0x1d, 0x25], p2sh: [0x1c, 0xba] },
} as const;

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58check(payload: Uint8Array): string {
  const full = concatBytes(payload, dsha(payload).subarray(0, 4));
  let n = full.reduce((a, b) => (a << 8n) | BigInt(b), 0n);
  let s = '';
  for (; n > 0n; n /= 58n) s = ALPHABET[Number(n % 58n)] + s;
  return s; // Zcash prefixes never start with a zero byte
}

export function unbase58(s: string, length: number): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const d = ALPHABET.indexOf(c);
    if (d < 0) throw new Error('not a base58 address');
    n = n * 58n + BigInt(d);
  }
  const hex = n.toString(16).padStart(length * 2, '0');
  if (hex.length !== length * 2) throw new Error('wrong address length');
  return hexToBytes(hex);
}

function unbase58check(s: string): Uint8Array {
  const full = unbase58(s, 26);
  const payload = full.slice(0, 22);
  if (dsha(payload).subarray(0, 4).some((b, i) => b !== full[22 + i])) throw new Error('address checksum mismatch');
  return payload;
}

export const p2shAddress = (scriptHash: Uint8Array, net: ZcashNetwork): string =>
  base58check(concatBytes(Uint8Array.from(PREFIX[net].p2sh), scriptHash));

export const p2pkhAddress = (keyHash: Uint8Array, net: ZcashNetwork): string =>
  base58check(concatBytes(Uint8Array.from(PREFIX[net].p2pkh), keyHash));

function decode(address: string, net: ZcashNetwork, kind: 'p2pkh' | 'p2sh', start: string): Uint8Array {
  const payload = unbase58check(address.trim());
  const [a, b] = PREFIX[net][kind];
  if (payload[0] !== a || payload[1] !== b) throw new Error(`expected a ${net} address that starts with ${start}`);
  return payload.slice(2);
}

/** Public key hash of a t1 (mainnet) or tm (testnet) address, as the seller enters it. */
export const keyHashFromAddress = (address: string, net: ZcashNetwork): Uint8Array =>
  decode(address, net, 'p2pkh', net === 'mainnet' ? 't1' : 'tm');

/** Script hash of a t3 (mainnet) or t2 (testnet) address. */
export const scriptHashFromAddress = (address: string, net: ZcashNetwork): Uint8Array =>
  decode(address, net, 'p2sh', net === 'mainnet' ? 't3' : 't2');

const word = (v: bigint): Uint8Array => hexToBytes(v.toString(16).padStart(64, '0'));

/** The order's redeem script, rebuilt locally so nobody has to trust the address the page or RPC shows. */
export function redeemScript(o: {
  chainId: bigint; market: string; orderId: bigint; recipient: string; zecKeyHash: Uint8Array;
}): Uint8Array {
  const commitment = keccak_256(concatBytes(word(o.chainId), word(BigInt(o.market)), word(o.orderId), word(BigInt(o.recipient))));
  return concatBytes(
    Uint8Array.of(0x20), commitment, Uint8Array.of(0x75, 0x76, 0xa9, 0x14), o.zecKeyHash, Uint8Array.of(0x88, 0xac),
  );
}

export const scriptHashOf = (script: Uint8Array): Uint8Array => hash160(script);
