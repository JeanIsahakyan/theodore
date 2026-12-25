/** `?checkout=success|cancel`: where Stripe Checkout sends people back. */
export type CheckoutResult = 'success' | 'cancel';

export function checkoutFromSearch(search: string): CheckoutResult | null {
  const v = new URLSearchParams(search).get('checkout');
  return v === 'success' || v === 'cancel' ? v : null;
}

/** The banner's text; `planName` is only used for success. */
export function bannerText(result: CheckoutResult, planName: string): string {
  return result === 'success'
    ? `You're on ${planName} now — it may take a minute to show in the app`
    : 'Checkout cancelled';
}

/** The web app's upgrade route, built by the web slice. */
export const upgradeUrl = (plan: 'pro' | 'team'): string =>
  `https://app.theodore.cloud/upgrade?plan=${plan}`;
