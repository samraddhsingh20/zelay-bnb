import { Reader, blake, concatBytes, dsha, hexToBytes, utf8ToBytes } from './bytes.ts';

export interface TxOut {
  value: bigint;
  script: Uint8Array;
}

/** The parts of a v5, v6 or v7 transaction id that the BNB contract needs. See ZcashTx.Proof. */
export interface TxDigests {
  txHeader: Uint8Array;
  prevoutsDigest: Uint8Array;
  sequenceDigest: Uint8Array;
  outputs: Uint8Array;
  transparentTail: Uint8Array;
  rest: Uint8Array;
}

export interface Tx {
  version: number;
  txid: Uint8Array;
  outputs: TxOut[];
  hasTransparentInputs: boolean;
  /** Missing for v4 and older, which NU7 no longer allows in blocks. */
  digests?: TxDigests;
}

const V5_GROUP = 0x26a7270a;
const V6_GROUP = 0xd884b698;
const V7_GROUP = 0x8787a320;
const NONE = new Uint8Array(0);

function readTransparent(r: Reader) {
  const prevouts: Uint8Array[] = [];
  const sequences: Uint8Array[] = [];
  const nIn = r.compact();
  for (let i = 0; i < nIn; i++) {
    prevouts.push(r.bytes(36));
    r.bytes(r.compact());
    sequences.push(r.bytes(4));
  }
  const nOut = r.compact();
  const start = r.pos;
  const outputs: TxOut[] = [];
  for (let i = 0; i < nOut; i++) {
    const value = r.u64();
    outputs.push({ value, script: r.bytes(r.compact()) });
  }
  return { nIn, prevouts, sequences, outputs, rawOutputs: r.buf.subarray(start, r.pos) };
}

interface SaplingSpend { cv: Uint8Array; nf: Uint8Array; rk: Uint8Array }
interface NoteOut { cv: Uint8Array; cm: Uint8Array; epk: Uint8Array; enc: Uint8Array; out: Uint8Array }

function readSapling(r: Reader): { spends: SaplingSpend[]; outs: NoteOut[] } {
  const spends = Array.from({ length: r.compact() }, () => ({ cv: r.bytes(32), nf: r.bytes(32), rk: r.bytes(32) }));
  const outs = Array.from({ length: r.compact() }, () => ({
    cv: r.bytes(32), cm: r.bytes(32), epk: r.bytes(32), enc: r.bytes(580), out: r.bytes(80),
  }));
  return { spends, outs };
}

/** Spends digest and outputs digest. The anchor is hashed for v5 only. */
function saplingDigests({ spends, outs }: ReturnType<typeof readSapling>, v6up: boolean, anchor: Uint8Array): Uint8Array[] {
  return [
    spends.length === 0
      ? blake('ZTxIdSSpendsHash')
      : blake(
          'ZTxIdSSpendsHash',
          blake('ZTxIdSSpendCHash', ...spends.map((s) => s.nf)),
          v6up
            ? blake('ZTxIdSSpendNH_v6', ...spends.flatMap((s) => [s.cv, s.rk]))
            : blake('ZTxIdSSpendNHash', ...spends.flatMap((s) => [s.cv, anchor, s.rk])),
        ),
    outs.length === 0
      ? blake('ZTxIdSOutputHash')
      : blake(
          'ZTxIdSOutputHash',
          blake('ZTxIdSOutC__Hash', ...outs.flatMap((o) => [o.cm, o.epk, o.enc.subarray(0, 52)])),
          blake('ZTxIdSOutM__Hash', ...outs.map((o) => o.enc.subarray(52, 564))),
          blake('ZTxIdSOutN__Hash', ...outs.flatMap((o) => [o.cv, o.enc.subarray(564), o.out])),
        ),
  ];
}

const saplingEffects = (r: Reader, v6up: boolean, anchor: Uint8Array) => saplingDigests(readSapling(r), v6up, anchor);

function saplingDigest(r: Reader, v6: boolean): Uint8Array {
  const s = readSapling(r);
  if (s.spends.length + s.outs.length === 0) return blake('ZTxIdSaplingHash');
  const valueBalance = r.bytes(8);
  const anchor = s.spends.length > 0 ? r.bytes(32) : NONE;
  r.bytes(s.spends.length * (192 + 64) + s.outs.length * 192 + 64); // proofs and signatures
  return blake('ZTxIdSaplingHash', ...saplingDigests(s, v6, anchor), valueBalance);
}

type Personals = readonly [string, string, string, string];
const ORCHARD_V5: Personals = ['ZTxIdOrchardHash', 'ZTxIdOrcActCHash', 'ZTxIdOrcActMHash', 'ZTxIdOrcActNHash'];
const ORCHARD_V6: Personals = ['ZTxIdOrchardH_v6', 'ZTxIdOrcActCHash', 'ZTxIdOrcActMHash', 'ZTxIdOrcActNHash'];
const IRONWOOD_V6: Personals = ['ZTxIdIronwd_H_v6', 'ZTxIdIrnActCH_v6', 'ZTxIdIrnActMH_v6', 'ZTxIdIrnActNH_v6'];

type Action = NoteOut & { nf: Uint8Array; rk: Uint8Array };

const readActions = (r: Reader): Action[] =>
  Array.from({ length: r.compact() }, () => ({
    cv: r.bytes(32), nf: r.bytes(32), rk: r.bytes(32), cm: r.bytes(32), epk: r.bytes(32), enc: r.bytes(580), out: r.bytes(80),
  }));

const actionDigests = (actions: Action[], p: Personals): Uint8Array[] => [
  blake(p[1], ...actions.flatMap((a) => [a.nf, a.cm, a.epk, a.enc.subarray(0, 52)])),
  blake(p[2], ...actions.map((a) => a.enc.subarray(52, 564))),
  blake(p[3], ...actions.flatMap((a) => [a.cv, a.rk, a.enc.subarray(564), a.out])),
];

/** Orchard and Ironwood bundles share one encoding and differ in personalizations. */
function actionsDigest(r: Reader, p: Personals, withAnchor: boolean): Uint8Array {
  const actions = readActions(r);
  if (actions.length === 0) return blake(p[0]);
  const flags = r.bytes(1);
  const valueBalance = r.bytes(8);
  const anchor = r.bytes(32);
  r.bytes(r.compact()); // proofs
  r.bytes(64 * actions.length + 64); // signatures
  return blake(p[0], ...actionDigests(actions, p), flags, valueBalance, withAnchor ? anchor : NONE);
}

const branchPersonal = (txHeader: Uint8Array): Uint8Array =>
  concatBytes(utf8ToBytes('ZcashTxHash_'), txHeader.subarray(8, 12));

export function txidFromDigests(d: TxDigests): Uint8Array {
  const v7 = d.txHeader[0] === 7;
  const transparent = blake(
    v7 ? 'ZTxIdTranspaH_v7' : 'ZTxIdTranspaHash',
    d.prevoutsDigest, d.sequenceDigest, blake('ZTxIdOutputsHash', d.outputs), d.transparentTail,
  );
  if (!v7) return blake(branchPersonal(d.txHeader), blake('ZTxIdHeadersHash', d.txHeader), transparent, d.rest);
  return blake(
    branchPersonal(d.txHeader), blake('ZTxIdHeadersH_v7', d.txHeader), d.rest.subarray(0, 32),
    blake('ZTxIdEffBnd_Hash', Uint8Array.of(0, 0), transparent, d.rest.subarray(32)),
  );
}

export function readTx(r: Reader): Tx {
  const start = r.pos;
  const header = r.u32();
  const overwintered = header >>> 31 === 1;
  const version = header & 0x7fffffff;

  if (!overwintered || version < 5) return readLegacyTx(r, start, version, overwintered);

  const group = r.u32();
  if (version === 7 && group === V7_GROUP) return readV7(r, start);
  const v6 = version === 6 && group === V6_GROUP;
  if (!v6 && !(version === 5 && group === V5_GROUP)) throw new Error(`unsupported transaction version ${version}`);
  r.bytes(12); // branch id, lock time, expiry height
  const txHeader = r.buf.slice(start, r.pos);

  const t = readTransparent(r);
  const digests: TxDigests = {
    txHeader,
    prevoutsDigest: blake('ZTxIdPrevoutHash', ...t.prevouts),
    sequenceDigest: blake('ZTxIdSequencHash', ...t.sequences),
    outputs: t.rawOutputs.slice(),
    transparentTail: NONE,
    rest: concatBytes(
      saplingDigest(r, v6), actionsDigest(r, v6 ? ORCHARD_V6 : ORCHARD_V5, !v6), v6 ? actionsDigest(r, IRONWOOD_V6, false) : NONE,
    ),
  };
  if (t.nIn > 0 || t.outputs.length > 0) {
    return { version, txid: txidFromDigests(digests), outputs: t.outputs, hasTransparentInputs: t.nIn > 0, digests };
  }
  // A transaction without any transparent part hashes nothing for it, and has no output to prove.
  const txid = blake(
    branchPersonal(txHeader), blake('ZTxIdHeadersHash', txHeader), blake('ZTxIdTranspaHash'), digests.rest,
  );
  return { version, txid, outputs: [], hasTransparentInputs: false };
}

/** v7 (ZIP 248, active since NU8): a map of value changes and two maps of length-prefixed bundles. */
function readV7(r: Reader, start: number): Tx {
  r.bytes(8); // branch id, expiry height
  const txHeader = r.buf.slice(start, r.pos);

  const nDeltas = r.compact();
  const deltasStart = r.pos;
  for (let i = 0; i < nDeltas; i++) {
    r.compact();
    r.compact();
    r.bytes(8);
  }
  const deltasDigest = blake('ZTxIdVPDeltaHash', r.buf.subarray(deltasStart, r.pos));

  let transparent: (Omit<TxDigests, 'txHeader' | 'rest'> & { outs: TxOut[]; nIn: number }) | undefined;
  const others: Uint8Array[] = [];
  const nBundles = r.compact();
  for (let i = 0; i < nBundles; i++) {
    const tagStart = r.pos;
    const type = r.compact();
    const variant = r.compact();
    const tag = r.buf.slice(tagStart, r.pos);
    const data = new Reader(r.bytes(r.compact()));
    if (variant !== 0) throw new Error(`unsupported bundle ${type}.${variant}`);
    if (type === 0) {
      transparent = readTransparentV7(data);
    } else {
      others.push(tag, effectsDigest(type, data));
    }
    if (data.pos !== data.buf.length) throw new Error('trailing bytes in bundle');
  }
  const nAuth = r.compact();
  for (let i = 0; i < nAuth; i++) {
    r.compact();
    r.compact();
    r.bytes(r.compact());
  }

  const rest = concatBytes(deltasDigest, ...others);
  if (transparent) {
    const { outs, nIn, ...t } = transparent;
    const digests = { txHeader, ...t, rest };
    return { version: 7, txid: txidFromDigests(digests), outputs: outs, hasTransparentInputs: nIn > 0, digests };
  }
  const txid = blake(
    branchPersonal(txHeader), blake('ZTxIdHeadersH_v7', txHeader), deltasDigest, blake('ZTxIdEffBnd_Hash', ...others),
  );
  return { version: 7, txid, outputs: [], hasTransparentInputs: false };
}

function readTransparentV7(r: Reader) {
  const prevouts: Uint8Array[] = [];
  const sequences: Uint8Array[] = [];
  const nIn = r.compact();
  for (let i = 0; i < nIn; i++) {
    prevouts.push(r.bytes(36));
    sequences.push(r.bytes(4));
  }
  const nOut = r.compact();
  const outStart = r.pos;
  const outs: TxOut[] = [];
  for (let i = 0; i < nOut; i++) {
    const value = r.u64();
    outs.push({ value, script: r.bytes(r.compact()) });
  }
  const outputs = r.buf.slice(outStart, r.pos);
  const nPqIn = new Reader(r.buf, r.pos).compact();
  const hasLockTime = nIn + nPqIn > 0;
  const pq = r.bytes(r.buf.length - r.pos - (hasLockTime ? 4 : 0)); // post-quantum inputs and outputs, as serialized
  return {
    prevoutsDigest: blake('ZTxIdPrevoutHash', ...prevouts), sequenceDigest: blake('ZTxIdSequencHash', ...sequences),
    outputs, transparentTail: concatBytes(blake('ZTxIdPqTrnspHash', pq), hasLockTime ? r.bytes(4) : NONE),
    outs, nIn: nIn + nPqIn,
  };
}

function effectsDigest(type: number, r: Reader): Uint8Array {
  if (type === 1) return blake('ZTxIdCoinbasHash', r.bytes(r.buf.length));
  if (type === 2) return blake('ZTxIdSaplingH_v7', ...saplingEffects(r, true, NONE));
  if (type === 3) return orchardEffectsV7(r, 'ZTxIdOrchardH_v7', ORCHARD_V6);
  if (type === 4) return orchardEffectsV7(r, 'ZTxIdIronwd_Hash', IRONWOOD_V6);
  throw new Error(`unsupported bundle type ${type}`);
}

function orchardEffectsV7(r: Reader, personal: string, p: Personals): Uint8Array {
  const actions = readActions(r);
  return blake(personal, ...actionDigests(actions, p), actions.length > 0 ? r.bytes(1) : NONE);
}

/** v1 to v4: the id is the double SHA-256 of the whole transaction. Only needed to read older blocks. */
function readLegacyTx(r: Reader, start: number, version: number, overwintered: boolean): Tx {
  if (overwintered) r.u32();
  const t = readTransparent(r);
  r.u32(); // lock time
  if (overwintered) r.u32(); // expiry height
  let shielded = 0;
  let nSpends = 0;
  let nOutputs = 0;
  if (version >= 4 && overwintered) {
    r.bytes(8);
    nSpends = r.compact();
    r.bytes(nSpends * 384);
    nOutputs = r.compact();
    r.bytes(nOutputs * 948);
    shielded = nSpends + nOutputs;
  }
  if (version >= 2) {
    const n = r.compact();
    if (n > 0) r.bytes(n * (version >= 4 ? 1698 : 1802) + 96);
  }
  if (shielded > 0) r.bytes(64);
  return {
    version, txid: dsha(r.buf.subarray(start, r.pos)), outputs: t.outputs, hasTransparentInputs: t.nIn > 0,
  };
}

export const parseTx = (raw: Uint8Array | string): Tx => {
  const r = new Reader(typeof raw === 'string' ? hexToBytes(raw) : raw);
  const tx = readTx(r);
  if (r.pos !== r.buf.length) throw new Error('trailing bytes after transaction');
  return tx;
};
