import { createPublicClient, createWalletClient, defineChain, http, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bsc, bscTestnet } from 'viem/chains';
import { readFileSync } from 'node:fs';
import { bytesToHex, hexToBytes, type PaymentProof } from '@zelay/zcash';
import type { NetName } from './p2p.ts';

export interface Deployment {
  bnbChainId: number;
  zcashNetwork: NetName;
  headerChain: Hex;
  market: Hex;
  deployBlock: number;
}

const local = defineChain({
  id: 31337, name: 'Local', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
});

/** Commands that send transactions call this first, for a clear message. */
export function requireKey(): void {
  if (!process.env.RELAYER_PRIVATE_KEY) throw new Error('set RELAYER_PRIVATE_KEY');
}

export function clients(chainId: number, key = process.env.RELAYER_PRIVATE_KEY) {
  const chain = [bscTestnet, bsc, local].find((c) => c.id === chainId);
  if (!chain) throw new Error(`unsupported chain ${chainId}`);
  const transport = http(process.env.BNB_RPC_URL);
  // Commands that only read, such as `collect`, run without a key of their own.
  const secret = (key as Hex) || generatePrivateKey();
  const account = privateKeyToAccount(secret);
  return {
    account,
    secret,
    pub: createPublicClient({ chain, transport }),
    wallet: createWalletClient({ chain, transport, account }),
  };
}
export type Clients = ReturnType<typeof clients>;

export const loadDeployment = (path: string): Deployment => JSON.parse(readFileSync(path, 'utf8'));

export const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
export const bytes = (h: Hex): Uint8Array => hexToBytes(h.slice(2));

export const proofArgs = (p: PaymentProof) => ({
  blockHeader: hex(p.blockHeader), txIndex: BigInt(p.txIndex), merklePath: p.merklePath.map(hex),
  txHeader: hex(p.txHeader), prevoutsDigest: hex(p.prevoutsDigest), sequenceDigest: hex(p.sequenceDigest),
  outputs: hex(p.outputs), transparentTail: hex(p.transparentTail), rest: hex(p.rest),
});
