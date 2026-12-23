/**
 * Deploys the light client and the market.
 *   node src/deploy.ts <bnbChainId> <zcashNetwork> <output.json>
 * The starting point is a Zcash block about 40 blocks deep. It is read from a public peer by
 * following headers from a known block, then written to the output file so
 * that anyone can compare it with a block explorer.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Hex } from 'viem';
import { zcashHeaderChainAbi, zelayMarketAbi } from '@zelay/contracts';
import headerChainCode from '@zelay/contracts/ZcashHeaderChain.bytecode.json' with { type: 'json' };
import marketCode from '@zelay/contracts/ZelayMarket.bytecode.json' with { type: 'json' };
import { toDisplay } from '@zelay/zcash';
import { clients, hex, requireKey, type Clients, type Deployment } from './chain.ts';
import { followHeaders } from './follow.ts';
import { type NetName } from './p2p.ts';

export interface Params { powLimit: bigint; window: number; spacing: number; minDifficultyGap: number }

/** Consensus parameters since NU7 (ZIP 218). */
export const PARAMS: Record<'mainnet' | 'testnet', Params> = {
  mainnet: { powLimit: (1n << 243n) - 1n, window: 102, spacing: 25, minDifficultyGap: 0 },
  testnet: { powLimit: (1n << 251n) - 1n, window: 102, spacing: 25, minDifficultyGap: 450 },
};
const NU7 = { mainnet: 3_543_405, testnet: 4_465_026 };
const DEPTH = 40; // blocks between the starting point and the current tip

/** Recent blocks, reached by following headers from the checkpoints in zebra-chain/src/parameters/checkpoint. */
export const ANCHOR = {
  mainnet: { height: 3_707_779, hash: '0000000000ff372eca9f1f4368039857c14058b60acbd455fb19239d45c0eef7' },
  testnet: { height: 4_777_057, hash: '000004d29cae21ec288bca6d58d10382612c42a911631cacce9055832f41d32b' },
};

export async function deployContracts(
  c: Clients, zcashNetwork: NetName, p: Params, tipHeight: number, last: { hash: Uint8Array; time: number; bits: number }[],
): Promise<Deployment> {
  const deploy = async (abi: readonly unknown[], bytecode: string, args: unknown[]) => {
    const hash = await c.wallet.deployContract({ abi, bytecode: bytecode as Hex, args } as Parameters<typeof c.wallet.deployContract>[0]);
    const r = await c.pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success' || !r.contractAddress) throw new Error(`deployment failed: ${hash}`);
    console.log('deployed', r.contractAddress, hash, `gas ${r.gasUsed}`);
    return { address: r.contractAddress, block: Number(r.blockNumber) };
  };
  const chain = await deploy(zcashHeaderChainAbi, headerChainCode.bytecode, [
    p, tipHeight, last.map((l) => hex(l.hash)), last.map((l) => (BigInt(l.time) << 32n) | BigInt(l.bits)),
  ]);
  const market = await deploy(zelayMarketAbi, marketCode.bytecode, [chain.address]);
  return {
    bnbChainId: c.pub.chain.id, zcashNetwork, headerChain: chain.address as Hex, market: market.address as Hex, deployBlock: chain.block,
  };
}

/** Follows headers from the anchor and deploys with a starting point about DEPTH blocks behind the tip. */
export async function deployLive(c: Clients, net: 'mainnet' | 'testnet', out: string): Promise<Deployment> {
  const p = PARAMS[net];
  const span = p.window + 11;
  console.log(`following headers from ${ANCHOR[net].height}`);
  const { height, headers: recent } = await followHeaders(net, ANCHOR[net], span + DEPTH);
  const last = recent.slice(0, span);
  const start = height - recent.length + span;
  if (last.length < span || start - span + 1 < NU7[net]) throw new Error('not enough headers after NU7');
  console.log(`starting point: height ${start}, block ${toDisplay(last.at(-1)!.hash)}`);
  const d = await deployContracts(c, net, p, start, last);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ ...d, checkpoint: { height: start, hash: toDisplay(last.at(-1)!.hash) } }, null, 2) + '\n');
  return d;
}

async function main(): Promise<void> {
  requireKey();
  const [chainId, net, out] = process.argv.slice(2);
  if (!chainId || (net !== 'mainnet' && net !== 'testnet') || !out) {
    throw new Error('usage: node src/deploy.ts <bnbChainId> <mainnet|testnet> <output.json>');
  }
  await deployLive(clients(Number(chainId)), net, out);
}

if (import.meta.main) await main().catch((e) => { console.error(e); process.exit(1); });
