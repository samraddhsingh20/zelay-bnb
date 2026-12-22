import { NoirZcashWalletAdapter } from '@rhea-finance/zcash-wallet-adapter/noir-wallet';
import type { ZcashNetwork } from '@zelay/zcash';

/** Asks Noir Wallet to pay from the shielded balance. Returns the Zcash transaction id. */
export async function payWithNoir(network: ZcashNetwork, to: string, amount: string): Promise<string> {
  const noir = new NoirZcashWalletAdapter({ network });
  await noir.connect();
  return noir.signAndSendTransaction({ to, amount, fundingSource: 'shielded' });
}
