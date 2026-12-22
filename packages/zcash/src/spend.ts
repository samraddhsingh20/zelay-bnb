/**
 * Spends the ZEC that buyers sent to a seller's order addresses. Builds a v5 transaction with
 * transparent inputs only (ZIP 225, ZIP 244), which Zcash still accepts after NU8.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { blake, concatBytes, dsha, hash160, bytesToHex, utf8ToBytes } from './bytes.ts';
import { p2shScript } from './block.ts';
import { base58check, unbase58, type ZcashNetwork } from './address.ts';

export interface Coin {
  txid: Uint8Array; // internal byte order
  index: number;
  value: bigint;
  redeemScript: Uint8Array;
}

export interface SighashInput { prevout: Uint8Array; sequence: Uint8Array; value: bigint; script: Uint8Array }

const le = (v: bigint | number, n: number): Uint8Array => {
  const out = new Uint8Array(n);
  let x = BigInt(v);
  for (let i = 0; i < n; i++, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
};
const size = (n: number): Uint8Array => (n < 0xfd ? Uint8Array.of(n) : concatBytes(Uint8Array.of(0xfd), le(n, 2)));
const withSize = (b: Uint8Array): Uint8Array => concatBytes(size(b.length), b);

/** ZIP 244 signature digest for SIGHASH_ALL on one transparent input. */
export function sighashAll(
  t: { header: Uint8Array; inputs: SighashInput[]; outputs: Uint8Array; rest: Uint8Array }, index: number,
): Uint8Array {
  const input = t.inputs[index]!;
  const transparent = blake(
    'ZTxIdTranspaHash',
    Uint8Array.of(1),
    blake('ZTxIdPrevoutHash', ...t.inputs.map((i) => i.prevout)),
    blake('ZTxTrAmountsHash', ...t.inputs.map((i) => le(i.value, 8))),
    blake('ZTxTrScriptsHash', ...t.inputs.map((i) => withSize(i.script))),
    blake('ZTxIdSequencHash', ...t.inputs.map((i) => i.sequence)),
    blake('ZTxIdOutputsHash', t.outputs),
    blake('Zcash___TxInHash', input.prevout, le(input.value, 8), withSize(input.script), input.sequence),
  );
  return blake(
    concatBytes(utf8ToBytes('ZcashTxHash_'), t.header.subarray(8, 12)),
    blake('ZTxIdHeadersHash', t.header), transparent, t.rest,
  );
}

/** ZIP 317 conventional fee for transparent inputs and one output. */
export const conventionalFee = (inputBytes: number): bigint => 5_000n * BigInt(Math.max(2, Math.ceil(inputBytes / 150)));

const INPUT_BYTES = 36 + 1 + (1 + 73 + 1 + 33 + 1 + 59) + 4; // largest signature

export function collect(coins: Coin[], secretKey: Uint8Array, toKeyHash: Uint8Array, branchId: number): { raw: Uint8Array; fee: bigint; sent: bigint } {
  if (coins.length === 0) throw new Error('nothing to collect');
  const publicKey = secp256k1.getPublicKey(secretKey, true);
  const keyHash = bytesToHex(hash160(publicKey));
  for (const c of coins) {
    if (bytesToHex(c.redeemScript.subarray(37, 57)) !== keyHash) throw new Error('this key does not own one of the payments');
  }
  const fee = conventionalFee(coins.length * INPUT_BYTES);
  const sent = coins.reduce((s, c) => s + c.value, 0n) - fee;
  if (sent < 1_000n) throw new Error('the payments are smaller than the fee');

  const header = concatBytes(le(0x80000005, 4), le(0x26a7270a, 4), le(branchId, 4), le(0, 4), le(0, 4));
  const sequence = le(0xffffffff, 4);
  const inputs = coins.map((c) => ({
    prevout: concatBytes(c.txid, le(c.index, 4)), sequence, value: c.value, script: p2shScript(hash160(c.redeemScript)),
  }));
  const out = concatBytes(Uint8Array.of(0x76, 0xa9, 0x14), toKeyHash, Uint8Array.of(0x88, 0xac));
  const outputs = concatBytes(le(sent, 8), withSize(out));
  const rest = concatBytes(blake('ZTxIdSaplingHash'), blake('ZTxIdOrchardHash'));

  const txIns = inputs.map((input, i) => {
    const signature = secp256k1.sign(sighashAll({ header, inputs, outputs, rest }, i), secretKey, { lowS: true });
    const scriptSig = concatBytes(
      withSize(concatBytes(signature.toDERRawBytes(), Uint8Array.of(1))), withSize(publicKey), withSize(coins[i]!.redeemScript),
    );
    return concatBytes(input.prevout, withSize(scriptSig), sequence);
  });
  const raw = concatBytes(header, size(txIns.length), ...txIns, Uint8Array.of(1), outputs, Uint8Array.of(0, 0, 0));
  return { raw, fee, sent };
}

const WIF = { mainnet: 0x80, testnet: 0xef } as const;

export const encodeKey = (secretKey: Uint8Array, net: ZcashNetwork): string =>
  base58check(concatBytes(Uint8Array.of(WIF[net]), secretKey, Uint8Array.of(1)));

export function decodeKey(wif: string, net: ZcashNetwork): Uint8Array {
  const b = unbase58(wif.trim(), 38);
  const payload = b.slice(0, 34);
  if (dsha(payload).subarray(0, 4).some((x, i) => x !== b[34 + i]) || payload[0] !== WIF[net] || payload[33] !== 1) {
    throw new Error(`not a ${net} private key for a compressed address`);
  }
  return payload.slice(1, 33);
}

export const newKey = (): Uint8Array => secp256k1.utils.randomPrivateKey();
export const keyHashOf = (secretKey: Uint8Array): Uint8Array => hash160(secp256k1.getPublicKey(secretKey, true));
