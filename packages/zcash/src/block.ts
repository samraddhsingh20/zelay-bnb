import { Reader, concatBytes, dsha, toDisplay } from './bytes.ts';
import { readTx, type Tx, type TxDigests } from './tx.ts';

export const HEADER_LENGTH = 1487;

export interface BlockHeader {
  raw: Uint8Array;
  hash: Uint8Array;
  prev: Uint8Array;
  merkleRoot: Uint8Array;
  time: number;
  bits: number;
}

export interface Block {
  header: BlockHeader;
  txs: Tx[];
}

export interface PaymentProof extends TxDigests {
  blockHeader: Uint8Array;
  txIndex: number;
  merklePath: Uint8Array[];
}

export function parseHeader(raw: Uint8Array): BlockHeader {
  if (raw.length !== HEADER_LENGTH) throw new Error(`header must be ${HEADER_LENGTH} bytes, got ${raw.length}`);
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return {
    raw, hash: dsha(raw), prev: raw.slice(4, 36), merkleRoot: raw.slice(36, 68),
    time: v.getUint32(100, true), bits: v.getUint32(104, true),
  };
}

export function parseBlock(raw: Uint8Array): Block {
  const r = new Reader(raw);
  const header = parseHeader(r.bytes(HEADER_LENGTH).slice());
  const n = r.compact();
  const txs: Tx[] = [];
  for (let i = 0; i < n; i++) txs.push(readTx(r));
  if (r.pos !== raw.length) throw new Error('trailing bytes after block');
  if (toDisplay(merkleRoot(txs.map((t) => t.txid))) !== toDisplay(header.merkleRoot)) {
    throw new Error('transactions do not match the block header');
  }
  return { header, txs };
}

const nextLevel = (level: Uint8Array[]): Uint8Array[] => {
  const up: Uint8Array[] = [];
  for (let i = 0; i < level.length; i += 2) up.push(dsha(concatBytes(level[i]!, level[i + 1] ?? level[i]!)));
  return up;
};

export function merkleRoot(ids: Uint8Array[]): Uint8Array {
  let level = ids;
  while (level.length > 1) level = nextLevel(level);
  return level[0]!;
}

export function merklePath(ids: Uint8Array[], index: number): Uint8Array[] {
  const path: Uint8Array[] = [];
  let level = ids;
  for (let i = index; level.length > 1; i >>= 1) {
    path.push(level[i ^ 1] ?? level[i]!);
    level = nextLevel(level);
  }
  return path;
}

export function buildProof(block: Block, txIndex: number): PaymentProof {
  const tx = block.txs[txIndex];
  if (!tx?.digests) throw new Error('transaction has no provable transparent output');
  return {
    ...tx.digests,
    blockHeader: block.header.raw,
    txIndex,
    merklePath: merklePath(block.txs.map((t) => t.txid), txIndex),
  };
}

/** Indexes of the transactions that pay a P2SH script hash. */
export function findPayments(block: Block, scriptHash: Uint8Array): number[] {
  const want = toDisplay(p2shScript(scriptHash));
  return block.txs.flatMap((t, i) => (t.digests && t.outputs.some((o) => toDisplay(o.script) === want) ? [i] : []));
}

export const p2shScript = (scriptHash: Uint8Array): Uint8Array =>
  concatBytes(Uint8Array.of(0xa9, 0x14), scriptHash, Uint8Array.of(0x87));
