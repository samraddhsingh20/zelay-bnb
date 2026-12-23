/**
 * The whole demo on this machine: a local BNB chain, the devnet Zcash node, a relayer and the web app, with a
 * test wallet built in. Needs `anvil`, and Rust the first time, to build the devnet miner.
 *   npm run demo
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
const root = fileURLToPath(new URL('..', import.meta.url));

if (!existsSync(`${root}/tools/devnet-miner/target/release/devnet-miner`)) {
  console.log('building the devnet miner, once');
  const { status, error } = spawnSync('cargo', ['build', '--release'], { cwd: `${root}/tools/devnet-miner`, stdio: 'inherit' });
  if (status !== 0) throw error ?? new Error('the devnet miner did not build');
}

const anvil = spawn('anvil', ['--silent'], { stdio: 'inherit' });
let web: ChildProcess | undefined;
const stop = () => { anvil.kill(); web?.kill(); process.exit(); };
anvil.on('error', () => { console.error('anvil did not start. Install Foundry: https://getfoundry.sh'); process.exit(1); });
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
web = spawn(process.execPath, [`${root}/node_modules/vite/bin/vite.js`], { cwd: `${root}/web`, stdio: 'inherit' });

const peer = await Peer.open('devnet', '127.0.0.1', port);
for (;;) {
  await node.mine(1);
  await syncHeaders(c, d, peer);
  await settleOrders(c, d, peer);
  await new Promise((r) => setTimeout(r, 4_000));
}
