import { blake2b } from '@noble/hashes/blake2b';
import { sha256 } from '@noble/hashes/sha256';
import { ripemd160 } from '@noble/hashes/ripemd160';

export { bytesToHex, hexToBytes, concatBytes, utf8ToBytes } from '@noble/hashes/utils';
import { concatBytes, utf8ToBytes, bytesToHex } from '@noble/hashes/utils';

export const dsha = (b: Uint8Array): Uint8Array => sha256(sha256(b));
export const hash160 = (b: Uint8Array): Uint8Array => ripemd160(sha256(b));

/** BLAKE2b-256 with a 16-byte personalization. */
export function blake(personal: string | Uint8Array, ...data: Uint8Array[]): Uint8Array {
  const p = typeof personal === 'string' ? utf8ToBytes(personal) : personal;
  if (p.length !== 16) throw new Error('personalization must be 16 bytes');
  return blake2b(concatBytes(...data), { dkLen: 32, personalization: p });
}

/** Block and transaction hashes are shown with their bytes reversed. */
export const toDisplay = (hash: Uint8Array): string => bytesToHex(Uint8Array.from(hash).reverse());

export class Reader {
  readonly buf: Uint8Array;
  pos: number;
  private readonly view: DataView;

  constructor(buf: Uint8Array, pos = 0) {
    this.buf = buf;
    this.pos = pos;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  bytes(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('unexpected end of data');
    this.pos += n;
    return this.buf.subarray(this.pos - n, this.pos);
  }
  u8(): number {
    return this.bytes(1)[0]!;
  }
  u16(): number {
    this.bytes(2);
    return this.view.getUint16(this.pos - 2, true);
  }
  u32(): number {
    this.bytes(4);
    return this.view.getUint32(this.pos - 4, true);
  }
  u64(): bigint {
    this.bytes(8);
    return this.view.getBigUint64(this.pos - 8, true);
  }
  compact(): number {
    const n = this.u8();
    if (n < 0xfd) return n;
    if (n === 0xfd) return this.u16();
    if (n === 0xfe) return this.u32();
    throw new Error('compact size too large');
  }
}
