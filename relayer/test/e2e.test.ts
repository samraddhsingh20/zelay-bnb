/**
 * The whole flow on local chains: a seller posts BNB, a buyer reserves some for a fresh address and pays
 * from the shielded pool, and the relayer carries headers and the payment proof to the contracts.
 * Needs `anvil` and a built tools/devnet-miner.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { parseEther, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { zcashHeaderChainAbi, zelayMarketAbi } from '@zelay/contracts';
import { bytesToHex, redeemScript, scriptHashOf } from '@zelay/zcash';
import { DEVNET } from '../../tools/devnet.ts';
import { DEVNET_START, DevnetNode } from '../../tools/devnet-node.ts';
import { bytes, clients, type Clients, type Deployment } from '../src/chain.ts';
import { deployContracts } from '../src/deploy.ts';
import { Peer } from '../src/p2p.ts';
import { settleOrders, syncHeaders } from '../src/relay.ts';

const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // public test key
const KEY_HASH: Hex = '0x00112233445566778899aabbccddeeff00112233';
const PORT = 8547;

let anvil: ChildProcess;
let node: DevnetNode;
let peer: Peer;
let c: Clients;
let d: Deployment;

before(async () => {
  process.env.BNB_RPC_URL = `http://127.0.0.1:${PORT}`;
  process.env.RELAYER_PRIVATE_KEY = ANVIL_KEY;
  anvil = spawn('anvil', ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
  c = clients(31337);
  for (let i = 0; i < 100; i++) {
    if (await c.pub.getChainId().then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  node = new DevnetNode();
  peer = await Peer.open('devnet', '127.0.0.1', await node.listen(0));
  d = await deployContracts(c, 'devnet', { ...DEVNET }, DEVNET_START, node.start);
});

after(() => {
  peer?.close();
  node?.stop();
  anvil?.kill();
});

const write = async (functionName: string, args: unknown[], value = 0n): Promise<void> => {
  const { request } = await c.pub.simulateContract({
    account: c.account, address: d.market, abi: zelayMarketAbi, functionName, args, value,
  } as never);
  await c.pub.waitForTransactionReceipt({ hash: await c.wallet.writeContract(request as never) });
};
const tipHeight = () => c.pub.readContract({ address: d.headerChain, abi: zcashHeaderChainAbi, functionName: 'tipHeight' });

test('shielded ZEC becomes BNB at a fresh address, with nothing but public data', async () => {
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  await write('createOffer', [`0x${'0'.repeat(40)}`, 0n, KEY_HASH, parseEther('0.5'), 1_000_000n, 2_000_000_000n, 3, 0n], parseEther('5'));
  await write('reserve', [0n, 50_000_000n, recipient, 0n]);

  // The payer rebuilds the address instead of trusting the page or the RPC node.
  const order = await c.pub.readContract({ address: d.market, abi: zelayMarketAbi, functionName: 'orders', args: [0n] });
  const local = scriptHashOf(redeemScript({ chainId: 31337n, market: d.market, orderId: 0n, recipient, zecKeyHash: bytes(KEY_HASH) }));
  assert.equal(order.scriptHash, `0x${bytesToHex(local)}`);

  node.pay(local, 50_000_000n);
  await node.mine(2);
  assert.equal(await syncHeaders(c, d, peer), 2);
  assert.equal(await settleOrders(c, d, peer), 0, 'two confirmations are not enough');
  assert.equal(await c.pub.getBalance({ address: recipient }), 0n);

  await node.mine(2);
  assert.equal(await syncHeaders(c, d, peer), 2);
  assert.equal(await tipHeight(), 1004n);
  assert.equal(await settleOrders(c, d, peer), 1);
  assert.equal(await c.pub.getBalance({ address: recipient }), parseEther('0.25'));

  assert.equal(await settleOrders(c, d, peer), 0, 'a second run finds nothing to do');
});

test('the relayer catches up over many headers', async () => {
  await node.mine(25);
  assert.equal(await syncHeaders(c, d, peer), 25);
  assert.equal(await tipHeight(), 1029n);
});
