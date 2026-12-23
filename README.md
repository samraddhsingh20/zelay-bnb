# Zelay

**Pay any BNB Chain address from shielded ZEC. BNB Chain checks the Zcash payment itself.**

A seller locks BNB or a token on BNB Chain and names a price in ZEC. A buyer reserves some of it for any BNB
address and gets a one-time Zcash address. They pay it from any Zcash wallet, straight from the shielded pool.
A contract on BNB Chain then verifies the Zcash blocks and the payment, and releases the tokens.

There is no bridge operator, oracle, custodian, wrapped token or admin key.

## Why

Most ways to bring ZEC to BNB Chain ask you to trust someone: a custodian that holds the ZEC, a committee that
signs for it, or a solver that sees both sides of the trade. Atomic swaps avoid that, but both people must stay
online and the buyer needs special wallet software. Zelay needs neither. The proof is public data that anyone
can submit, and the buyer's part is an ordinary Zcash payment.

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
   Chain when paying. The web app computes the address itself, so a dishonest server cannot swap it.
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

Known limits: a buyer who pays after the seller has released and closed the order has no refund on Zcash. Zcash
testnet has little mining power, so testnet proofs show that the system works, not that it is secure there.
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
(cd tools/devnet-miner && cargo build --release)
node tools/demo.ts                # local BNB chain, a small Zcash network with real Equihash mining, a relayer
npm run dev -w @zelay/web         # in a second terminal
```

Add the local chain (`http://127.0.0.1:8545`, chain id 31337) to your wallet and import one of Anvil's public test
keys. The payment page has a demo button that plays the part of the Zcash wallet.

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
(cd contracts && forge test)      # 42 tests
npm test                          # 15 tests, including the whole flow on local chains
npm run typecheck
```

The light client follows 60 consecutive blocks from December 2026 on both Zcash networks, with the settings used in
deployment, and checks proofs of real transactions in them. Other tests cover 89 older headers, the official test vectors for v5, v6 and v7 transaction ids and for ZIP 244
signatures, 60 random difficulty histories checked against a second implementation, reorganizations, forged
proofs, and tampered headers. The seller's transactions are checked with the Zcash Foundation's script engine.
One test takes thousands of random steps as sellers, buyers and relayers, and checks after each one that the
market holds exactly what it owes.

`npm audit` warns about packages that the Noir Wallet adapter installs. The web app imports only the adapter's
Noir Wallet module, so those packages are not in the built site.

## Evidence on the test networks

The contracts run on BNB testnet and have followed 41 real Zcash testnet blocks there, from 4,777,200 to 4,777,240. The
relayer read them from public Zcash nodes and the contract checked each one.

| | |
|---|---|
| Light client | [`0x856035011ca19bab14ae73489bce3e6f4115f07a`](https://testnet.bscscan.com/address/0x856035011ca19bab14ae73489bce3e6f4115f07a) |
| Market | [`0xa950a67c66c1ff3aa0eeb03996e08296bc458fad`](https://testnet.bscscan.com/address/0xa950a67c66c1ff3aa0eeb03996e08296bc458fad) |
| Zcash blocks 4,777,200 to 4,777,219 | [transaction](https://testnet.bscscan.com/tx/0x03f939d476c0daf93923db9ea81811494d49b4566a3496a167ef8d922a997dfa), 8,269,608 gas |
| Zcash blocks 4,777,220 to 4,777,239 | [transaction](https://testnet.bscscan.com/tx/0xb23c4e91bb0f88450e2e2a302ac1ccda583b86f5f1a23105b6e99de797086d93), 8,266,701 gas |
| Zcash block 4,777,240 | [transaction](https://testnet.bscscan.com/tx/0x879e210d7b98fd71d768a2d2627fbf9b02b885dcb38c094d81749c67ad6ab163), 1,026,770 gas |

A complete order, paid with test ZEC, has not run there yet. The details are in `deployments/testnet-trial.json`.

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
