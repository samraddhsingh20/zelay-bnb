/**
 * A small Zcash-like chain for tests and the local demo. The blocks carry real Equihash(200,9) proofs of
 * work at the lowest difficulty. The shielded parts of transactions are random bytes, because no node
 * validates them here.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  HEADER_LENGTH, concatBytes, bytesToHex, hexToBytes, merkleRoot, p2shScript, parseHeader, parseTx,
} from '../packages/zcash/src/index.ts';

export const DEVNET = { powLimit: 0x7fffffn << 232n, window: 17, spacing: 25, minDifficultyGap: 0 };
const MINER = fileURLToPath(new URL('./devnet-miner/target/release/devnet-miner', import.meta.url));

export interface Link { hash: Uint8Array; time: number; bits: number }

export function toTarget(bits: number): bigint {
  const size = bits >>> 24;
  const word = BigInt(bits & 0x7fffff);
  return size <= 3 ? word >> BigInt(8 * (3 - size)) : word << BigInt(8 * (size - 3));
}

export function toCompact(t: bigint): number {
  let size = Math.ceil(t.toString(2).length / 8);
  let word = Number(size <= 3 ? t << BigInt(8 * (3 - size)) : t >> BigInt(8 * (size - 3)));
  if (word & 0x800000) { word >>= 8; size++; }
  return size * 2 ** 24 + word;
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** Reference version of the Zcash difficulty rule, written from the protocol specification. */
export function expectedBits(chain: Link[], p: { powLimit: bigint; window: number; spacing: number }): number {
  const last = chain.slice(-p.window);
  const mean = last.reduce((s, b) => s + toTarget(b.bits), 0n) / BigInt(p.window);
  const times = chain.map((b) => b.time);
  const span = median(times.slice(-11)) - median(times.slice(-p.window - 11, -p.window));
  const want = p.window * p.spacing;
  const damped = want + Math.trunc((span - want) / 4);
  const bounded = Math.max(Math.floor(want * 84 / 100), Math.min(Math.floor(want * 132 / 100), damped));
  const target = (mean / BigInt(want)) * BigInt(bounded);
  return toCompact(target < p.powLimit ? target : p.powLimit);
}

const le = (v: bigint | number, n: number): Uint8Array => {
  const out = new Uint8Array(n);
  let x = BigInt(v);
  for (let i = 0; i < n; i++, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
};

const deltas = (...d: [number, bigint][]): Uint8Array =>
  concatBytes(Uint8Array.of(d.length), ...d.map(([type, v]) => concatBytes(Uint8Array.of(type, 0), le(BigInt.asUintN(64, v), 8))));
const bundle = (type: number, data: Uint8Array): Uint8Array =>
  concatBytes(Uint8Array.of(type, 0), Uint8Array.of(0xfd), le(data.length, 2), data);

/** A v7 transaction funded from the Ironwood pool (`shielded`), or a v6 one with a transparent input. */
export function paymentTx(scriptHash: Uint8Array, zat: bigint, shielded = true): Uint8Array {
  const script = p2shScript(scriptHash);
  const outputs = concatBytes(Uint8Array.of(1), le(zat, 8), Uint8Array.of(script.length), script);
  const branch = le(0x42e13092, 4);
  if (!shielded) {
    return concatBytes(
      le(0x80000006, 4), le(0xd884b698, 4), branch, le(0, 4), le(0, 4),
      Uint8Array.of(1), randomBytes(32), le(0, 4), Uint8Array.of(0), le(0xffffffff, 4), outputs,
      Uint8Array.of(0, 0, 0, 0), // no Sapling spends or outputs, no Orchard or Ironwood actions
    );
  }
  const fee = 10_000n;
  const actions = 2;
  return concatBytes(
    le(0x80000007, 4), le(0x8787a320, 4), branch, le(0, 4),
    deltas([0, -zat], [4, zat + fee], [5, -fee]),
    Uint8Array.of(2),
    bundle(0, concatBytes(Uint8Array.of(0), outputs, Uint8Array.of(0, 0))),
    bundle(4, concatBytes(Uint8Array.of(actions), randomBytes(820 * actions), Uint8Array.of(7))),
    Uint8Array.of(1),
    bundle(4, randomBytes(1_000)), // stands in for proofs and signatures, which the txid does not cover
  );
}

/** Any other transaction, to fill blocks. */
export const fillerTx = (): Uint8Array => paymentTx(randomBytes(20), 1_000n, false);

export class Miner {
  private readonly proc = spawn(MINER, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  private readonly waiting: ((line: string) => void)[] = [];
  constructor() {
    createInterface({ input: this.proc.stdout }).on('line', (l) => this.waiting.shift()?.(l));
  }
  /** Returns the full serialized block. */
  async mine(o: { prev: Uint8Array; time: number; bits: number; txs: Uint8Array[]; version?: number }): Promise<Uint8Array> {
    const root = merkleRoot(o.txs.map((t) => parseTx(t).txid));
    const prefix = concatBytes(
      le(o.version ?? 4, 4), o.prev, root, randomBytes(32), le(o.time, 4), le(o.bits, 4), randomBytes(32),
    );
    const line = await new Promise<string>((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(bytesToHex(prefix) + '\n');
    });
    return concatBytes(hexToBytes(line), Uint8Array.of(o.txs.length), ...o.txs);
  }
  stop(): void {
    this.proc.stdin.end();
  }
}

/** Invented history that a devnet light client starts from. */
export function checkpoint(tipTime: number, bits = toCompact(DEVNET.powLimit)): Link[] {
  const n = DEVNET.window + 11;
  return Array.from({ length: n }, (_, i) => ({
    hash: new Uint8Array(randomBytes(32)), time: tipTime - (n - 1 - i) * DEVNET.spacing, bits,
  }));
}

export class Devnet {
  readonly blocks: Uint8Array[] = [];
  readonly links: Link[];
  private readonly miner: Miner;
  constructor(links: Link[], miner: Miner) {
    this.links = [...links];
    this.miner = miner;
  }
  async add(txs: Uint8Array[] = [fillerTx()], gap = DEVNET.spacing): Promise<Uint8Array> {
    const prev = this.links.at(-1)!;
    const block = await this.miner.mine({
      prev: prev.hash, time: prev.time + gap, bits: expectedBits(this.links, DEVNET), txs,
    });
    const h = parseHeader(block.slice(0, HEADER_LENGTH));
    this.links.push({ hash: h.hash, time: h.time, bits: h.bits });
    this.blocks.push(block);
    return block;
  }
}
