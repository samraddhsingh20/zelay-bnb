/**
 * Prints the gas of deployment and of header batches with the real 102-block averaging window, on a local chain.
 * Needs `anvil` and a built tools/devnet-miner.   node tools/measure-gas.ts
 */
import { spawn } from 'node:child_process';
import { zcashHeaderChainAbi } from '../packages/contracts/index.ts';
import { HEADER_LENGTH, concatBytes } from '../packages/zcash/src/index.ts';
import { clients, hex } from '../relayer/src/chain.ts';
import { deployContracts } from '../relayer/src/deploy.ts';
import { DEVNET, Devnet, Miner, checkpoint } from './devnet.ts';

const PORT = 8549;
process.env.BNB_RPC_URL = `http://127.0.0.1:${PORT}`;
process.env.RELAYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // public test key
const anvil = spawn('anvil', ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
const miner = new Miner();
try {
  const c = clients(31337);
  for (let i = 0; i < 100 && !(await c.pub.getChainId().then(() => true, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
  DEVNET.window = 102;
  const start = checkpoint(Math.floor(Date.now() / 1000) - 3_600);
  const chain = new Devnet(start, miner);
  const d = await deployContracts(c, 'devnet', { ...DEVNET }, 1_000, start);
  for (const n of [1, 5, 20, 40]) {
    const headers: Uint8Array[] = [];
    for (let i = 0; i < n; i++) headers.push((await chain.add()).slice(0, HEADER_LENGTH));
    const { request } = await c.pub.simulateContract({
      account: c.account, address: d.headerChain, abi: zcashHeaderChainAbi, functionName: 'submit', args: [hex(concatBytes(...headers))],
    });
    const r = await c.pub.waitForTransactionReceipt({ hash: await c.wallet.writeContract(request) });
    console.log(`${n} headers: ${r.gasUsed} gas, ${r.gasUsed / BigInt(n)} each`);
  }
} finally {
  miner.stop();
  anvil.kill();
}
