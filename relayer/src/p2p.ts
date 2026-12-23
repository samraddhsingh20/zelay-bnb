/**
 * A minimal client for the Zcash peer-to-peer protocol. It asks ordinary public nodes for headers and
 * blocks, so the relayer needs no Zcash node, no API key and no trusted server. A lying peer can only
 * waste time: headers are checked by the BNB contract and blocks are checked against their header here.
 */
import { connect, type Socket } from 'node:net';
import { resolve4 } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import {
  HEADER_LENGTH, Reader, bytesToHex, concatBytes, dsha, parseBlock, parseHeader, utf8ToBytes,
  type Block, type BlockHeader,
} from '@zelay/zcash';

export type NetName = 'mainnet' | 'testnet' | 'devnet';

export const NETWORKS: Record<NetName, { magic: number; port: number; seeds: string[] }> = {
  mainnet: { magic: 0x6427e924, port: 8233, seeds: ['dnsseed.str4d.xyz', 'mainnet.seeder.zfnd.org', 'seeder.zec.rocks'] },
  testnet: {
    magic: 0xbff91afa, port: 18233,
    seeds: ['dnsseed.testnet.zodl.com', 'seeder.testnet.zec.rocks', 'testnet.seeder.zfnd.org'],
  },
  devnet: { magic: 0x5f3fe8aa, port: 18344, seeds: [] },
};

const PROTOCOL = 170_210;
const MAX_PAYLOAD = 8 * 1024 * 1024;

export const u32 = (v: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v, true);
  return b;
};
export const compactSize = (n: number): Uint8Array =>
  n < 0xfd ? Uint8Array.of(n) : n <= 0xffff ? Uint8Array.of(0xfd, n & 0xff, n >> 8) : concatBytes(Uint8Array.of(0xfe), u32(n));

export function frame(magic: number, command: string, payload: Uint8Array): Uint8Array {
  const name = new Uint8Array(12);
  name.set(utf8ToBytes(command));
  return concatBytes(u32(magic), name, u32(payload.length), dsha(payload).subarray(0, 4), payload);
}

/** Cuts a TCP stream into checked messages. Shared with the devnet node. */
export function framer(magic: number, onMessage: (command: string, payload: Uint8Array) => void) {
  let buf: Uint8Array = new Uint8Array(0);
  return (chunk: Uint8Array) => {
    buf = concatBytes(buf, chunk);
    while (buf.length >= 24) {
      const r = new Reader(buf);
      if (r.u32() !== magic) throw new Error('wrong network magic');
      const command = new TextDecoder().decode(r.bytes(12)).replace(/\0+$/, '');
      const length = r.u32();
      if (length > MAX_PAYLOAD) throw new Error('message too large');
      const checksum = bytesToHex(r.bytes(4));
      if (buf.length < 24 + length) return;
      const payload = r.bytes(length).slice();
      if (bytesToHex(dsha(payload).subarray(0, 4)) !== checksum) throw new Error('bad message checksum');
      buf = buf.slice(24 + length);
      onMessage(command, payload);
    }
  };
}

export function versionPayload(startHeight: number): Uint8Array {
  const address = new Uint8Array(26); // services, IPv6, port: all zero
  const time = new Uint8Array(8);
  new DataView(time.buffer).setBigInt64(0, BigInt(Math.floor(Date.now() / 1000)), true);
  const agent = utf8ToBytes('/zelay:0.1.0/');
  return concatBytes(
    u32(PROTOCOL), new Uint8Array(8), time, address, address, randomBytes(8),
    Uint8Array.of(agent.length), agent, u32(startHeight), Uint8Array.of(0),
  );
}

interface Waiter {
  command: string;
  accept: (payload: Uint8Array) => boolean;
  resolve: (payload: Uint8Array) => void;
  reject: (e: Error) => void;
}

export class Peer {
  startHeight = 0;
  private waiters: Waiter[] = [];
  private failure?: Error;
  private readonly socket: Socket;
  private readonly magic: number;
  readonly name: string;

  private constructor(socket: Socket, magic: number, name: string) {
    this.socket = socket;
    this.magic = magic;
    this.name = name;
    const feed = framer(magic, (c, p) => this.handle(c, p));
    socket.on('data', (d) => {
      try {
        feed(d);
      } catch (e) {
        this.fail(e as Error);
      }
    });
    socket.on('error', (e) => this.fail(e));
    socket.on('close', () => this.fail(new Error('peer closed the connection')));
  }

  static async open(net: NetName, host: string, port: number, timeout = 8_000): Promise<Peer> {
    const socket = connect({ host, port });
    await new Promise<void>((resolve, reject) => {
      socket.setTimeout(timeout, () => reject(new Error('connection timed out')));
      socket.once('connect', resolve);
      socket.once('error', reject);
    }).catch((e) => {
      socket.destroy();
      throw e;
    });
    socket.setTimeout(0);
    const peer = new Peer(socket, NETWORKS[net].magic, `${host}:${port}`);
    try {
      const version = peer.wait('version', timeout);
      const verack = peer.wait('verack', timeout);
      verack.catch(() => {}); // reported through `version` when both fail
      peer.send('version', versionPayload(0));
      const r = new Reader(await version);
      r.bytes(4 + 8 + 8 + 26 + 26 + 8);
      r.bytes(r.compact());
      peer.startHeight = r.u32();
      peer.send('verack', new Uint8Array(0));
      await verack;
      return peer;
    } catch (e) {
      peer.close();
      throw e;
    }
  }

  /** Headers after the first locator hash the peer knows, oldest first. At most 160. */
  async headers(locator: Uint8Array[]): Promise<BlockHeader[]> {
    const reply = this.wait('headers');
    this.send('getheaders', concatBytes(u32(PROTOCOL), compactSize(locator.length), ...locator, new Uint8Array(32)));
    const r = new Reader(await reply);
    const n = r.compact();
    const out: BlockHeader[] = [];
    for (let i = 0; i < n; i++) {
      out.push(parseHeader(r.bytes(HEADER_LENGTH).slice()));
      r.compact(); // transaction count, always 0
    }
    return out;
  }

  async block(hash: Uint8Array): Promise<Block> {
    return parseBlock(await this.rawBlock(hash));
  }

  async rawBlock(hash: Uint8Array): Promise<Uint8Array> {
    const want = bytesToHex(hash);
    const reply = this.wait('block', 30_000, (p) => bytesToHex(dsha(p.subarray(0, HEADER_LENGTH))) === want);
    this.send('getdata', concatBytes(Uint8Array.of(1), u32(2), hash));
    return reply;
  }

  /** Offers a transaction to the network. Nodes answer nothing, so watch the next blocks for it. */
  sendTransaction(raw: Uint8Array): void {
    this.send('tx', raw);
  }

  close(): void {
    this.socket.destroy();
  }

  private send(command: string, payload: Uint8Array): void {
    this.socket.write(frame(this.magic, command, payload));
  }

  private wait(command: string, timeout = 20_000, accept: Waiter['accept'] = () => true): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      const w: Waiter = { command, accept, resolve: () => {}, reject: () => {} };
      const timer = setTimeout(() => done(() => reject(new Error(`no ${command} from ${this.name}`))), timeout);
      const done = (f: () => void) => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((x) => x !== w);
        f();
      };
      w.resolve = (p) => done(() => resolve(p));
      w.reject = (e) => done(() => reject(e));
      this.waiters.push(w);
    });
  }

  private handle(command: string, payload: Uint8Array): void {
    if (command === 'ping') return this.send('pong', payload);
    this.waiters.find((w) => w.command === command && w.accept(payload))?.resolve(payload);
  }

  private fail(e: Error): void {
    this.failure ??= e;
    for (const w of [...this.waiters]) w.reject(e);
    this.socket.destroy();
  }
}

/** Connects to the first node that answers. `ZCASH_PEER=host:port` overrides the public seeds. */
export async function findPeer(net: NetName, override = process.env.ZCASH_PEER): Promise<Peer> {
  const { port, seeds } = NETWORKS[net];
  if (override) {
    const [host, p] = override.split(':');
    return Peer.open(net, host!, p ? Number(p) : port);
  }
  const found = (await Promise.allSettled(seeds.map((s) => resolve4(s)))).flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  if (found.length === 0) throw new Error(`no ${net} peers found: DNS seeds did not answer`);
  const shuffled = found.map((h) => [Math.random(), h] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  for (let i = 0; i < Math.min(shuffled.length, 40); i += 8) {
    const batch = shuffled.slice(i, i + 8).map((h) => Peer.open(net, h, port));
    const peer = await Promise.any(batch).catch(() => undefined);
    if (peer) {
      for (const b of batch) b.then((p) => p !== peer && p.close(), () => {});
      return peer;
    }
  }
  throw new Error(`none of the ${net} peers answered`);
}
