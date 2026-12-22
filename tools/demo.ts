/**
 * Everything on this machine: a local BNB chain, the devnet Zcash node, the relayer and the web app's
 * settings. Run it, then `npm run dev -w @zelay/web`. Needs `anvil` and a built tools/devnet-miner.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseEther, zeroAddress } from 'viem';
import { zelayMarketAbi } from '@zelay/contracts';
import { clients } from '../relayer/src/chain.ts';
import { deployContracts } from '../relayer/src/deploy.ts';
import { Peer } from '../relayer/src/p2p.ts';
import { settleOrders, syncHeaders } from '../relayer/src/relay.ts';
import { DEVNET } from './devnet.ts';
import { DEVNET_START, DevnetNode } from './devnet-node.ts';

const API = 18345;
process.env.BNB_RPC_URL = 'http://127.0.0.1:8545';
process.env.RELAYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // public test key
const anvil = spawn('anvil', ['--silent'], { stdio: 'inherit' });
const stop = () => { anvil.kill(); process.exit(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

const c = clients(31337);
while (!(await c.pub.getChainId().catch(() => 0))) await new Promise((r) => setTimeout(r, 200));
const node = new DevnetNode();
const port = await node.listen(undefined, API);
const d = await deployContracts(c, 'devnet', { ...DEVNET }, DEVNET_START, node.start);
const { request } = await c.pub.simulateContract({
  account: c.account, address: d.market, abi: zelayMarketAbi, functionName: 'createOffer', value: parseEther('20'),
  args: [zeroAddress, 0n, '0x00112233445566778899aabbccddeeff00112233', parseEther('0.52'), 1_000_000n, 500_000_000n, 3, parseEther('0.001')],
});
await c.pub.waitForTransactionReceipt({ hash: await c.wallet.writeContract(request) });
mkdirSync(new URL('../web/public', import.meta.url), { recursive: true });
writeFileSync(
  new URL('../web/public/deployment.json', import.meta.url),
  JSON.stringify({ ...d, rpcUrl: process.env.BNB_RPC_URL, devnetApi: `http://127.0.0.1:${API}` }, null, 2) + '\n',
);
console.log('ready: npm run dev -w @zelay/web');

const peer = await Peer.open('devnet', '127.0.0.1', port);
for (;;) {
  await node.mine(1);
  await syncHeaders(c, d, peer);
  await settleOrders(c, d, peer);
  await new Promise((r) => setTimeout(r, 4_000));
}
