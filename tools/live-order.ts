/**
 * One complete order on the public test networks, without a person at the keyboard:
 *   node tools/live-order.ts <deployment.json> <evidence.json> <wallet dir> <zcash-devtool binary>
 * It deploys the contracts if needed, posts an offer, reserves from a second BNB account, pays from the
 * shielded balance of a zcash-devtool wallet, relays until BNB Chain has paid the recipient, and collects the
 * ZEC as the seller. Every other key is derived from RELAYER_PRIVATE_KEY, which needs about 0.1 test BNB.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { concat, keccak256, parseEther, stringToHex, zeroAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { zcashHeaderChainAbi, zelayMarketAbi } from '@zelay/contracts';
import { keyHashOf, p2pkhAddress, p2shAddress, redeemScript, scriptHashOf, toDisplay } from '../packages/zcash/src/index.ts';
import { bytes, clients, hex, loadDeployment, requireKey, type Clients, type Deployment } from '../relayer/src/chain.ts';
import { collectCoins, findCoins } from '../relayer/src/collect.ts';
import { deployLive } from '../relayer/src/deploy.ts';
import { findPeer, type Peer } from '../relayer/src/p2p.ts';
import { settleOrders, syncHeaders } from '../relayer/src/relay.ts';

const ZAT = 5_000_000n; // 0.05 ZEC, half of what the test faucets give
const PRICE = parseEther('0.1');
const BOND = parseEther('0.001');
const CONFIRMATIONS = 10;
const MAX_AGE = 3 * 3600; // following more headers than this costs more than a new deployment
const PAID = 3; // ZelayMarket.Status

export interface Evidence { [step: string]: string | number }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs an order on contracts that exist. `pay` sends ZEC and returns the transaction id if it knows it. */
export async function runOrder(o: {
  seller: Clients; buyer: Clients; d: Deployment; connect: () => Promise<Peer>;
  pay: (address: string, zat: bigint) => Promise<string | undefined>; pollMs: number; timeoutMs: number;
}): Promise<Evidence> {
  const { seller, buyer, d } = o;
  const market = { address: d.market, abi: zelayMarketAbi } as const;
  const derive = (label: string): Hex => keccak256(concat([keccak256(stringToHex(label)), d.market, seller.account.address]));
  const send = async (c: Clients, functionName: string, args: unknown[], value = 0n): Promise<Hex> => {
    const { request } = await c.pub.simulateContract({ account: c.account, ...market, functionName, args, value } as never);
    const hash = await c.wallet.writeContract(request as never);
    const r = await c.pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
    console.log(functionName, hash);
    return hash;
  };
  const zecKey = bytes(keccak256(concat([seller.secret, stringToHex('zec')])));
  const zecKeyHash = keyHashOf(zecKey);
  const evidence: Evidence = { headerChain: d.headerChain, market: d.market };

  const fund = await seller.wallet.sendTransaction({ to: buyer.account.address, value: parseEther('0.005') });
  await seller.pub.waitForTransactionReceipt({ hash: fund });

  const amount = (ZAT * PRICE) / 100_000_000n;
  const offerId = await seller.pub.readContract({ ...market, functionName: 'offerCount' });
  evidence.offer = await send(
    seller, 'createOffer', [zeroAddress, 0n, hex(zecKeyHash), PRICE, 1_000_000n, 20_000_000n, CONFIRMATIONS, BOND], amount * 2n,
  );
  const orderId = await seller.pub.readContract({ ...market, functionName: 'orderCount' });
  const recipient = privateKeyToAccount(derive(`recipient ${orderId}`)).address; // has never been used
  evidence.recipient = recipient;
  evidence.reserve = await send(buyer, 'reserve', [offerId, ZAT, recipient, 0n], BOND);

  const script = redeemScript({ chainId: BigInt(d.bnbChainId), market: d.market, orderId, recipient, zecKeyHash });
  const order = await buyer.pub.readContract({ ...market, functionName: 'orders', args: [orderId] });
  if (order.scriptHash !== hex(scriptHashOf(script))) throw new Error('the contract computed a different Zcash address');
  const address = p2shAddress(scriptHashOf(script), d.zcashNetwork === 'mainnet' ? 'mainnet' : 'testnet');
  evidence.zcashAddress = address;
  console.log(`paying ${ZAT} zatoshi to ${address}`);
  const sent = await o.pay(address, ZAT);
  if (sent) evidence.zcashPayment = sent;

  let peer: Peer | undefined;
  for (const end = Date.now() + o.timeoutMs; ; await sleep(o.pollMs)) {
    try {
      peer ??= await o.connect();
      await syncHeaders(seller, d, peer);
      await settleOrders(seller, d, peer);
    } catch (e) {
      console.log('relayer:', (e as Error).message.split('\n')[0]);
      peer?.close();
      peer = undefined;
    }
    const now = await seller.pub.readContract({ ...market, functionName: 'orders', args: [orderId] });
    if (now.status === PAID) break;
    if (Date.now() > end) throw new Error('the payment was not settled in time');
  }
  const balance = await seller.pub.getBalance({ address: recipient });
  if (balance !== amount) throw new Error(`the recipient has ${balance} instead of ${amount}`);
  evidence.recipientReceivedWei = String(balance);

  const [paid] = await seller.pub.getContractEvents({
    ...market, eventName: 'OrderPaid', args: { orderId }, strict: true,
    fromBlock: BigInt(Math.max(d.deployBlock, Number(await seller.pub.getBlockNumber({ cacheTime: 0 })) - 5_000)),
  });
  if (paid) {
    evidence.settle = paid.transactionHash;
    evidence.zcashPayment = toDisplay(bytes(paid.args.zcashTxid));
    evidence.fromShieldedPool = String(paid.args.shieldedSource);
  }

  peer ??= await o.connect();
  let coins = await findCoins(seller, d, zecKeyHash, [orderId]);
  for (let i = 0; i < 10 && coins.length === 0; i++) { // public BNB nodes can lag a few blocks behind each other
    await sleep(3_000);
    coins = await findCoins(seller, d, zecKeyHash, [orderId]);
  }
  const { txid } = await collectCoins(seller, d, peer, coins, zecKey, zecKeyHash);
  evidence.zcashCollect = toDisplay(txid);
  console.log(`the seller has the ZEC at ${p2pkhAddress(zecKeyHash, 'testnet')}`);
  peer.close();
  return evidence;
}

async function main(): Promise<void> {
  requireKey();
  const [path, out, wallet, devtool] = process.argv.slice(2);
  if (!path || !out || !wallet || !devtool) {
    throw new Error('usage: node tools/live-order.ts <deployment.json> <evidence.json> <wallet dir> <zcash-devtool binary>');
  }
  const seller = clients(97);
  const buyer = clients(97, keccak256(concat([seller.secret, stringToHex('buyer')])));

  let d = existsSync(path) ? loadDeployment(path) : undefined;
  if (d) {
    const chain = { address: d.headerChain, abi: zcashHeaderChainAbi } as const;
    const tip = await seller.pub.readContract({ ...chain, functionName: 'tip' });
    const [, , time] = await seller.pub.readContract({ ...chain, functionName: 'headers', args: [tip] });
    if (Date.now() / 1000 - Number(time) > MAX_AGE) d = undefined;
  }
  d ??= await deployLive(seller, 'testnet', path);

  const evidence = await runOrder({
    seller, buyer, d, connect: () => findPeer('testnet'), pollMs: 20_000, timeoutMs: 45 * 60_000,
    pay: async (address, zat) => {
      const args = ['wallet', '-w', wallet, 'send', '-i', `${wallet}/identity.txt`, '--address', address, '--value', String(zat)];
      const printed = execFileSync(devtool, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      return printed.match(/\b[0-9a-f]{64}\b/)?.[0];
    },
  });
  writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), ...evidence }, null, 2) + '\n');
  console.log(evidence);
}

if (import.meta.main) await main().catch((e) => { console.error(e); process.exit(1); });
