/**
 * Whether the pricing page is live (docs/cloud-launch.md, the
 * `PLANS_BILLING` flag): a build-time switch, `VITE_PRICING_LIVE=1`. Off:
 * no Pricing link in the nav or footer, and /pricing says "coming soon"
 * with no prices and no upgrade buttons.
 */
export const PRICING_LIVE: boolean = import.meta.env.VITE_PRICING_LIVE === '1';
