import { NoirZcashWalletAdapter } from '@rhea-finance/zcash-wallet-adapter/noir-wallet';
import type { ZcashNetwork } from '@zelay/zcash';

/** Asks Noir Wallet to pay from the shielded balance. Returns the Zcash transaction id. */
export async function payWithNoir(network: ZcashNetwork, to: string, amount: string): Promise<string> {
  const noir = new NoirZcashWalletAdapter({ network });
  if (!(await noir.detect())) throw new Error('Noir Wallet is not in this browser. Pay from any Zcash wallet with the QR code or the address.');
  await noir.connect();
  return noir.signAndSendTransaction({ to, amount, fundingSource: 'shielded' });
}
