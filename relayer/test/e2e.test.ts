/**
 * The whole flow on local chains: a seller posts BNB, a buyer reserves some for a fresh address and pays
 * from the shielded pool, and the relayer carries headers and the payment proof to the contracts.
 * Needs `anvil` and a built tools/devnet-miner.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { zcashHeaderChainAbi, zelayMarketAbi } from '@zelay/contracts';
import { bytesToHex, collect, keyHashOf, newKey, redeemScript, scriptHashOf } from '@zelay/zcash';
import { DEVNET } from '../../tools/devnet.ts';
import { DEVNET_START, DevnetNode } from '../../tools/devnet-node.ts';
import { bytes, clients, hex, type Clients, type Deployment } from '../src/chain.ts';
import { collectCoins, findCoins } from '../src/collect.ts';
import { deployContracts } from '../src/deploy.ts';
import { Peer } from '../src/p2p.ts';
import { settleOrders, syncHeaders } from '../src/relay.ts';

const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // public test key
const SELLER = newKey();
const KEY_HASH = hex(keyHashOf(SELLER));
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
  await node.mine(4);
  assert.equal(await syncHeaders(c, d, peer, 5), 0, 'too few to be worth a transaction');
  await node.mine(21);
  assert.equal(await syncHeaders(c, d, peer), 25);
  assert.equal(await tipHeight(), 1029n);
});

test('the seller collects the ZEC, and nobody else can', async () => {
  assert.equal((await findCoins(c, d, keyHashOf(newKey()))).length, 0);
  const coins = await findCoins(c, d, keyHashOf(SELLER));
  assert.deepEqual(coins.map((x) => x.value), [50_000_000n]);

  // A thief who edits the script to name their own key no longer matches the paid address.
  const thief = newKey();
  const script = coins[0]!.redeemScript.slice();
  script.set(keyHashOf(thief), 37);
  const branch = 0x77190ad9;
  const stolen = collect([{ ...coins[0]!, redeemScript: script }], thief, keyHashOf(thief), branch).raw;
  assert.throws(() => node.accept(stolen), /script rejected|missing/);
  const bent = collect(coins, SELLER, keyHashOf(SELLER), branch).raw.slice();
  bent[70] = bent[70]! ^ 1; // inside the signature
  assert.throws(() => node.accept(bent), /script rejected/);

  const done = collectCoins(c, d, peer, coins, SELLER, keyHashOf(SELLER), 20_000);
  const mining = (async () => { for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 700)); await node.mine(1); } })();
  const { txid, sent, fee } = await done;
  await mining;
  assert.equal(sent + fee, 50_000_000n);
  assert.throws(() => node.accept(collect(coins, SELLER, keyHashOf(SELLER), branch).raw), /spent/);
  assert.equal(txid.length, 32);
});

test('an order that cannot be paid does not hold up the others', async () => {
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const first = await c.pub.readContract({ address: d.market, abi: zelayMarketAbi, functionName: 'orderCount' });
  await write('reserve', [0n, 50_000_000n, recipient, 0n]);
  await write('reserve', [0n, 50_000_000n, d.headerChain, 0n]); // this contract refuses BNB, and newer orders go first
  for (const id of [first, first + 1n]) {
    const o = await c.pub.readContract({ address: d.market, abi: zelayMarketAbi, functionName: 'orders', args: [id] });
    node.pay(bytes(o.scriptHash), 50_000_000n);
  }
  await node.mine(4);
  await syncHeaders(c, d, peer);
  assert.equal(await settleOrders(c, d, peer), 1);
  assert.equal(await c.pub.getBalance({ address: recipient }), parseEther('0.25'));
});

test('an unpaid reservation does not make the relayer read the same blocks again and again', async () => {
  await write('reserve', [0n, 50_000_000n, privateKeyToAccount(generatePrivateKey()).address, 0n]);
  await node.mine(3);
  await syncHeaders(c, d, peer);
  await settleOrders(c, d, peer);
  let reads = 0;
  const counting = { ...c, pub: new Proxy(c.pub, { get: (t, k) => {
    if (k === 'readContract') reads++;
    return Reflect.get(t, k);
  } }) };
  await settleOrders(counting, d, peer);
  const orders = Number(await c.pub.readContract({ address: d.market, abi: zelayMarketAbi, functionName: 'orderCount' }));
  assert.ok(reads < 10 + 3 * orders, `${reads} reads`);
});

test('a payment in a block that Zcash drops counts only once it is mined again', async () => {
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  const id = await c.pub.readContract({ address: d.market, abi: zelayMarketAbi, functionName: 'orderCount' });
  await write('reserve', [0n, 50_000_000n, recipient, 0n]);
  const { scriptHash } = await c.pub.readContract({ address: d.market, abi: zelayMarketAbi, functionName: 'orders', args: [id] });

  const before = await tipHeight();
  node.pay(bytes(scriptHash), 50_000_000n);
  await node.mine(2);
  await syncHeaders(c, d, peer);
  assert.equal(await settleOrders(c, d, peer), 0, 'two confirmations are not enough');

  node.dropBlocks(2);
  await node.mine(4); // longer, and without the payment
  assert.equal(await syncHeaders(c, d, peer), 4);
  assert.equal(await tipHeight(), before + 4n);
  assert.equal(await settleOrders(c, d, peer), 0, 'the payment is no longer in the chain');
  assert.equal(await c.pub.getBalance({ address: recipient }), 0n);

  node.pay(bytes(scriptHash), 50_000_000n);
  await node.mine(3);
  await syncHeaders(c, d, peer);
  assert.equal(await settleOrders(c, d, peer), 1);
  assert.equal(await c.pub.getBalance({ address: recipient }), parseEther('0.25'));
});
