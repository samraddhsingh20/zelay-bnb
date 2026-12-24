# Zelay

**Pay any BNB Chain address from shielded ZEC. BNB Chain checks the Zcash payment itself.**

A seller locks BNB or a token on BNB Chain and names a price in ZEC. A buyer reserves some of it for any BNB
address and gets a one-time Zcash address. They pay it from any Zcash wallet, straight from the shielded pool.
A contract on BNB Chain then verifies the Zcash blocks and the payment, and releases the tokens.

There is no bridge operator, oracle, custodian, wrapped token or admin key.

**[Open the app](https://samraddhsingh20.github.io/zelay-bnb/)** ·
[a finished payment on the public test networks](https://samraddhsingh20.github.io/zelay-bnb/#/order/0) ·
[its transactions](#evidence-on-the-test-networks) · [run it yourself](#run-it-on-your-computer)

## Why

Most ways to bring ZEC to BNB Chain ask you to trust someone: a custodian that holds the ZEC, a committee that
signs for it, or a solver that sees both sides of the trade. Atomic swaps avoid that, but both people must stay
online and the buyer needs special wallet software. Zelay needs neither. The proof is public data that anyone
can submit, and the buyer's part is an ordinary Zcash payment.

## Who it is for

- **ZEC holders** can use their shielded balance on BNB Chain: fund a new wallet, pay someone who wants BNB or a
  stablecoin, or buy a token. The recipient's address does not lead back to their Zcash history.
- **Sellers** earn the spread they set and receive native ZEC at a key they hold. They need no permission and no
  account, and they can sell BNB or any token.
- **BNB Chain** gets buyers who hold ZEC, without a wrapped asset whose backing users must trust. Other contracts can
  call `ZcashHeaderChain` themselves, for example to accept ZEC payments or to lock ZEC as collateral.

Sellers' income pays for the service, so it does not depend on a sponsor. What it needs to last is enough trade to
cover the relaying cost below, or a cheaper proof.

## How it works

1. **`ZcashHeaderChain`** is a Zcash light client in Solidity. For every header it checks the Equihash(200,9)
   solution, the difficulty rule, the median-time rule and the link to the previous block, then follows the
   chain with the most work. BNB Chain's BLAKE2 precompile makes that affordable.
2. **`ZelayMarket`** gives each order its own Zcash address, a P2SH address with this script:

   ```
   <keccak256(chainId, market, orderId, recipient)> OP_DROP
   OP_DUP OP_HASH160 <seller's key hash> OP_EQUALVERIFY OP_CHECKSIG
   ```

   The address itself commits to who gets paid on BNB Chain. The buyer adds no memo and signs nothing on BNB
   Chain when paying. The web app rebuilds the address itself and confirms the seller's key with a second BNB
   node, so one dishonest node cannot swap it.
3. **Anyone** submits a proof: the Merkle path from the transaction to a confirmed block, and the parts of the
   transaction id (ZIP 244 and its successors) that show the payment. The contract pays the committed recipient.
4. The seller collects the ZEC with their key at any time.

Transaction versions 5, 6 and 7 work, so Zelay covers both NU7 and NU8.

## What stays private

| | On Zcash | On BNB Chain |
|---|---|---|
| Where the ZEC came from | Hidden, when paid from the shielded pool | Hidden |
| The buyer's other ZEC and history | Hidden | Hidden |
| Amount and time | Public | Public |
| Recipient's BNB address | Not visible until someone matches the order | Public |
| Who reserved the order | Not visible | Public, so reserve from a separate address |

The contract records whether a payment had transparent inputs. Amount and time are public
on both sides. Zelay unlinks the BNB recipient from your Zcash history, not from the trade itself.

## What you trust

- **Zcash's proof of work.** Like every light client, this one assumes that miners do not extend a chain with
  invalid transactions. Faking a payment costs an attacker about the mining rewards of the required
  confirmations, roughly 1 ZEC per block. Sellers should keep the largest order well below that.
- **At least one relayer.** Anyone can be it. If nobody submits headers for a long time, a weaker fork is easier
  to present. An order that is not proven within 6 hours of the reservation can be released.
- **The starting block** given at deployment. Compare it with any block explorer.
- **Your offer's terms.** A seller picks the confirmations and the bond. The contract caps confirmations at 100
  blocks, about 40 minutes, so that a proof always fits in the 4 hours after the payment deadline.
- **Nobody else.** The contracts have no owner and cannot be changed.

Known limits:

- A buyer who pays after the seller has released and closed the order has no refund on Zcash. ZEC beyond the reserved
  amount buys nothing. The app shows the exact amount and the deadline.
- A reservation fixes the price for two hours, and holds the tokens for up to six. A buyer who walks away loses only
  the bond, so sellers should set one that makes this costly.
- Anyone can offer any token. The app sorts tokens by contract, never by name, and warns when a payment is not BNB.

Zcash testnet has little mining power, so testnet proofs show that the system works, not that it is secure there.
**The code has not been audited. Do not use it with real money.**

## Costs

Measured on a local chain with the real 102-block difficulty window: `node tools/measure-gas.ts`.

| Action | Gas |
|---|---|
| Deploy the light client | 7.1 million |
| Deploy the market | 2.9 million |
| One Zcash header, in a batch of 20 | 413,000 |
| One Zcash header on its own | 1.03 million |
| Settle a payment | 195,000 |

Zcash makes about 3,456 blocks a day, so following every header takes about 1.4 billion gas a day: 0.07 BNB at a
gas price of 0.05 gwei. The relayer sends headers in groups, because each transaction also has a fixed cost of
about 640,000 gas. This is the main cost of running without a trusted party. Buyers can add a tip for whoever
settles. The next step would be a zero-knowledge proof that covers many headers at once.

## Run it on your computer

You need Node 22.18 or later, [Foundry](https://getfoundry.sh) and Rust.

```sh
npm ci
npm run demo
```

This starts a local BNB chain, a small Zcash network with real Equihash mining, a relayer and the web app. Open the
address it prints. The page has test wallets built in, so you need no browser extension: enter any BNB address,
reserve, and press the demo button that pays from the shielded pool. Delivery takes about 20 seconds.

## Run it on the test networks

```sh
export RELAYER_PRIVATE_KEY=0x...  # a throwaway key with test BNB
export BNB_RPC_URL=https://bsc-testnet-rpc.publicnode.com
node relayer/src/deploy.ts 97 testnet deployments/testnet.json
node relayer/src/relay.ts deployments/testnet.json
```

The relayer talks to Zcash nodes directly and needs outgoing connections on port 18233. The **Testnet** workflow
runs the relayer on GitHub. It can also
make a complete order by itself (`tools/live-order.ts`), paid from the shielded balance of a new test wallet.

Sellers make a Zcash key first, use its address in the offer, and collect later. Ordinary wallets cannot sign for
order addresses.

```sh
node relayer/src/collect.ts key testnet my.key
node relayer/src/collect.ts deployments/testnet.json my.key <your Zcash address>
```

## Tests

```sh
(cd contracts && forge test)      # 49 tests
npm test                          # 20 tests, including the whole flow on local chains
npm run typecheck
```

The light client follows 60 consecutive blocks from December 2026 on both Zcash networks, with the settings used in
deployment, and checks proofs of real transactions in them. Other tests cover 89 older headers, the official test vectors for v5, v6 and v7 transaction ids and for ZIP 244
signatures, 60 random difficulty histories checked against a second implementation, reorganizations, forged
proofs, and tampered headers. The seller's transactions are checked with the Zcash Foundation's script engine.
One test takes thousands of random steps as sellers, buyers and relayers, and checks after each one that the
market holds exactly what it owes.

The Noir Wallet button goes through NoirWallet's own adapter and was tested with a simulated wallet, not yet with the
real extension. The payment on the public test networks came from
[zcash-devtool](https://github.com/zcash/zcash-devtool), a command-line wallet.

`npm audit` warns about packages that the Noir Wallet adapter installs. The web app imports only the adapter's
Noir Wallet module, so those packages are not in the built site.

## Evidence on the test networks

On December 23, 2026 (UTC), 0.05 test ZEC paid from the shielded pool released 0.001 test BNB to an address that had never been used.
The whole run took under five minutes, including deployment. We ran both sides with test keys.

| Step | |
|---|---|
| Light client | [`0xd0cf88c03019344a9f729592a670db10a9a16fd0`](https://testnet.bscscan.com/address/0xd0cf88c03019344a9f729592a670db10a9a16fd0) |
| Market | [`0xe84907482f0736d8bd776bfc7937ee2c689af616`](https://testnet.bscscan.com/address/0xe84907482f0736d8bd776bfc7937ee2c689af616) |
| Seller locks BNB | [transaction](https://testnet.bscscan.com/tx/0x9b532a5c857b3fe797e3a9c84e269204bb4689182a20c9002687ec5eecc72329) |
| Buyer reserves for the new address | [transaction](https://testnet.bscscan.com/tx/0x01b7e96cc3ed1094b8b8f53f75b5d5c7b4d637b33a99f37e9a68519f147de636) |
| Buyer pays from the shielded pool | [Zcash testnet transaction](https://testnet.zecblock.com/tx/29c8472ab770e6a5f77caaae9380c971999c402607f6c16084fc5dbbd7d2e58b) to `t2RpyKc8ykDUQ5go9WbkDZv8yJB1F2CNY2G` |
| BNB Chain checks the proof and pays | [transaction](https://testnet.bscscan.com/tx/0x3f6b4cac83ccb2bc434a2c045a5cb2de82d9126fb5c9e130b105b3b63c0bd6d7) |
| The recipient's balance | [`0xb95B53b8E7Aeb094CB64289362815935CbbF1231`](https://testnet.bscscan.com/address/0xb95B53b8E7Aeb094CB64289362815935CbbF1231) |
| Seller collects the ZEC | [Zcash testnet transaction](https://testnet.zecblock.com/tx/c5e31be5f2831edc097849b8c60eb0996c52f9f37b9449ddf5d39fa08756c631) |

`deployments/testnet.json` and `deployments/testnet-order.json` hold the same data. `tools/live-order.ts` repeats the
run with new contracts. An earlier light client, in `deployments/testnet-trial.json`, followed 41 Zcash blocks.

## Layout

| Folder | Content |
|---|---|
| `contracts/` | Light client, transaction proofs and market in Solidity |
| `packages/zcash/` | Zcash blocks, transactions, addresses and proofs in TypeScript |
| `relayer/` | Zcash network client, relayer, deployment and the seller's collection command |
| `web/` | The app, with [NoirWallet](https://github.com/NoirWallet/zcash-wallet-adapter) support |
| `tools/` | Local Zcash network, demo and fixtures |

## Credits

[Himess/seam](https://github.com/Himess/seam) is an earlier Zcash light client for Base. Zelay was written
independently for BNB Chain. The block and transaction fixtures come from Zebra and zcash-test-vectors.
Released under the MIT License.
