/**
 * A pretend Zcash node for the devnet chain. It speaks the same peer-to-peer messages as a real node, so
 * the relayer runs unchanged against it. A small HTTP API stands in for a wallet:
 *   POST /pay  {"address": "t2...", "zat": "50000000"}   queue a payment funded from the shielded pool
 *   POST /mine {"blocks": 6}                             mine now
 *   GET  /     {"height": ...}
 */
import { createServer as createTcp, type Server } from 'node:net';
import { createServer as createHttp } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  HEADER_LENGTH, Reader, bytesToHex, concatBytes, parseBlock, parseHeader, parseTx, scriptHashFromAddress, sighashAll, type TxOut,
} from '../packages/zcash/src/index.ts';
import { NETWORKS, compactSize, frame, framer, versionPayload } from '../relayer/src/p2p.ts';
import { Devnet, Miner, checkpoint, fillerTx, paymentTx, type Link } from './devnet.ts';

const CHECKER = fileURLToPath(new URL('./devnet-miner/target/release/check-script', import.meta.url));

export const DEVNET_START = 1_000; // height of the checkpoint tip

export class DevnetNode {
  readonly start: Link[];
  private readonly chain: Devnet;
  private readonly miner = new Miner();
  private readonly mempool: Uint8Array[] = [];
  private readonly spent = new Set<string>();
  private readonly servers: Server[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(tipTime = Math.floor(Date.now() / 1000) - 60) {
    this.start = checkpoint(tipTime);
    this.chain = new Devnet(this.start, this.miner);
  }

  get height(): number {
    return DEVNET_START + this.chain.blocks.length;
  }

  pay(scriptHash: Uint8Array, zat: bigint, shielded = true): void {
    this.mempool.push(paymentTx(scriptHash, zat, shielded));
  }

  /** Takes a transaction that spends transparent outputs, after the Zcash script engine approves every input. */
  accept(raw: Uint8Array): void {
    const outputs = new Map<string, TxOut>(this.chain.blocks.flatMap((b) => parseBlock(b).txs).flatMap((t) =>
      t.outputs.map((o, i) => [`${bytesToHex(t.txid)}:${i}`, o] as const)));
    const r = new Reader(raw, 20);
    const names: string[] = [];
    const scriptSigs: Uint8Array[] = [];
    const inputs = Array.from({ length: r.compact() }, () => {
      const prevout = r.bytes(36);
      const name = `${bytesToHex(prevout.subarray(0, 32))}:${new Reader(prevout, 32).u32()}`;
      const spent = outputs.get(name);
      if (!spent || this.spent.has(name)) throw new Error(`missing or spent output ${name}`);
      names.push(name);
      scriptSigs.push(r.bytes(r.compact()));
      return { prevout, sequence: r.bytes(4), value: spent.value, script: spent.script };
    });
    const tx = parseTx(raw);
    const { txHeader: header, outputs: outs, rest } = tx.digests!;
    if (inputs.reduce((s, i) => s + i.value, 0n) < tx.outputs.reduce((s, o) => s + o.value, 0n)) throw new Error('spends too much');
    const lines = inputs.map((i, n) =>
      [scriptSigs[n]!, i.script, sighashAll({ header, inputs, outputs: outs, rest }, n)].map(bytesToHex).join(' '));
    const check = spawnSync(CHECKER, { input: lines.join('\n') + '\n', encoding: 'utf8' });
    if (check.status !== 0) throw new Error(`script rejected: ${check.stdout}${check.stderr}`);
    names.forEach((n) => this.spent.add(n));
    this.mempool.push(raw);
  }

  /** Mines blocks one after another, even when callers overlap. */
  mine(blocks = 1): Promise<void> {
    const run = this.queue.then(async () => {
      for (let i = 0; i < blocks; i++) await this.chain.add([fillerTx(), ...this.mempool.splice(0)]);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Forgets the newest blocks, as a node does when it learns of a chain with more work. Their payments are lost. */
  dropBlocks(count: number): void {
    this.chain.blocks.splice(-count);
    this.chain.links.splice(-count);
  }

  async listen(p2pPort = NETWORKS.devnet.port, httpPort?: number): Promise<number> {
    const { magic } = NETWORKS.devnet;
    const tcp = createTcp((socket) => {
      const send = (c: string, p: Uint8Array) => socket.write(frame(magic, c, p));
      const feed = framer(magic, (command, payload) => {
        if (command === 'version') {
          send('version', versionPayload(this.height));
          send('verack', new Uint8Array(0));
          send('ping', new Uint8Array(8));
        } else if (command === 'getheaders') {
          const r = new Reader(payload);
          r.u32();
          const locator = Array.from({ length: r.compact() }, () => bytesToHex(r.bytes(32)));
          const known = this.chain.links.map((l) => bytesToHex(l.hash));
          const at = locator.map((h) => known.indexOf(h)).find((i) => i >= 0) ?? -1;
          const from = Math.max(0, at + 1 - this.start.length);
          const blocks = this.chain.blocks.slice(from, from + 160);
          send('headers', concatBytes(
            compactSize(blocks.length), ...blocks.flatMap((b) => [b.slice(0, HEADER_LENGTH), Uint8Array.of(0)]),
          ));
        } else if (command === 'getdata') {
          const r = new Reader(payload);
          for (let n = r.compact(); n > 0; n--) {
            r.u32();
            const want = bytesToHex(r.bytes(32));
            const block = this.chain.blocks.find((b) => bytesToHex(parseHeader(b.slice(0, HEADER_LENGTH)).hash) === want);
            if (block) send('block', block);
          }
        } else if (command === 'tx') {
          this.accept(payload.slice());
        }
      });
      socket.on('data', (d) => {
        try {
          feed(d);
        } catch {
          socket.destroy();
        }
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((r) => tcp.listen(p2pPort, '127.0.0.1', r));
    this.servers.push(tcp);
    if (httpPort !== undefined) this.serveHttp(httpPort);
    return (tcp.address() as { port: number }).port;
  }

  private serveHttp(port: number): void {
    const http = createHttp(async (req, res) => {
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-headers', 'content-type');
      try {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (req.method === 'POST' && req.url === '/pay') {
          const { address, zat } = JSON.parse(body);
          this.pay(scriptHashFromAddress(address, 'testnet'), BigInt(zat));
        } else if (req.method === 'POST' && req.url === '/mine') {
          await this.mine(Math.min(Number(JSON.parse(body || '{}').blocks ?? 1), 50));
        }
        res.end(JSON.stringify({ height: this.height }));
      } catch (e) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: (e as Error).message }));
      }
    });
    http.listen(port, '127.0.0.1');
    this.servers.push(http);
  }

  stop(): void {
    this.miner.stop();
    for (const s of this.servers) s.close();
  }
}
