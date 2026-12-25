/**
 * A tiny Stripe client: only the calls billing makes, over `fetch`, no SDK.
 * Requests are form-encoded like Stripe's API (`a[b][0]=v`); every write
 * carries an `Idempotency-Key`. Tests use `FakeStripe` (./fake-stripe.ts).
 *
 * ```text
 * checkout ─▶ createCustomer (once per org) ─▶ createCheckoutSession ─▶ { url }
 * portal   ─▶ createPortalSession                                     ─▶ { url }
 * webhook  ─▶ retrieveSubscription (checkout / invoice events)
 * seats    ─▶ retrieveSubscription ─▶ updateSubscriptionQuantity
 * metering ─▶ createMeterEvent (POST /v1/billing/meter_events)
 * ```
 */
import { CloudError } from '../errors';

export interface StripeSubscriptionItem {
  id: string;
  quantity?: number;
  price: { id: string };
  /** Since API 2025-03-31 the period is on the item. */
  current_period_start?: number;
  current_period_end?: number;
}

export interface StripeSubscription {
  id: string;
  object: 'subscription';
  customer: string | { id: string };
  /** active, trialing, past_due, unpaid, canceled, incomplete, incomplete_expired, paused */
  status: string;
  metadata?: Record<string, string>;
  items: { data: StripeSubscriptionItem[] };
  /** Before API 2025-03-31 the period is on the subscription. */
  current_period_start?: number;
  current_period_end?: number;
}

export interface StripeCheckoutSession {
  id: string;
  object: 'checkout.session';
  mode: 'subscription' | 'payment' | 'setup';
  url: string | null;
  customer: string | null;
  subscription: string | null;
  client_reference_id: string | null;
  metadata?: Record<string, string>;
}

export interface StripeCustomer {
  id: string;
  metadata?: Record<string, string>;
}

export interface StripePortalSession {
  id: string;
  url: string;
}

export interface CheckoutSessionInput {
  orgId: string;
  customerId: string;
  /** The plan's price (with quantity) and the metered overage price (none). */
  lineItems: { price: string; quantity?: number }[];
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
}

export interface MeterEventInput {
  eventName: string;
  customerId: string;
  /** Whole units (billing reports minutes). */
  value: number;
  /** Stripe drops a second event with the same identifier (24 h+). */
  identifier: string;
  /** Unix seconds; absent: Stripe's now. */
  timestamp?: number;
}

export interface StripeApi {
  createCustomer(input: {
    orgId: string;
    idempotencyKey: string;
  }): Promise<StripeCustomer>;
  createCheckoutSession(
    input: CheckoutSessionInput,
  ): Promise<StripeCheckoutSession>;
  createPortalSession(input: {
    customerId: string;
    returnUrl: string;
  }): Promise<StripePortalSession>;
  retrieveSubscription(id: string): Promise<StripeSubscription>;
  /** Sets one item's quantity (seats), prorated (Stripe's default). */
  updateSubscriptionQuantity(input: {
    subscriptionId: string;
    itemId: string;
    quantity: number;
    idempotencyKey: string;
  }): Promise<StripeSubscription>;
  createMeterEvent(input: MeterEventInput): Promise<void>;
}

type Form = { [k: string]: FormValue };
type FormValue = string | number | boolean | undefined | Form | FormValue[];

/** Stripe's form encoding: nested keys in brackets, arrays by index. */
export function formEncode(params: Form): string {
  const out = new URLSearchParams();
  const walk = (prefix: string, v: FormValue) => {
    if (v === undefined) return;
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(`${prefix}[${i}]`, x));
    } else if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(`${prefix}[${k}]`, x);
    } else {
      out.append(prefix, String(v));
    }
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return out.toString();
}

const API = 'https://api.stripe.com';

export class StripeClient implements StripeApi {
  constructor(
    private readonly secretKey: string,
    private readonly fetcher: typeof fetch = (i, init) => fetch(i, init),
    private readonly base = API,
  ) {}

  createCustomer(input: { orgId: string; idempotencyKey: string }) {
    return this.call<StripeCustomer>(
      'POST',
      '/v1/customers',
      { metadata: { org_id: input.orgId } },
      input.idempotencyKey,
    );
  }

  createCheckoutSession(input: CheckoutSessionInput) {
    return this.call<StripeCheckoutSession>(
      'POST',
      '/v1/checkout/sessions',
      {
        mode: 'subscription',
        customer: input.customerId,
        client_reference_id: input.orgId,
        line_items: input.lineItems.map((l) => ({
          price: l.price,
          quantity: l.quantity,
        })),
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        metadata: { org_id: input.orgId },
        subscription_data: { metadata: { org_id: input.orgId } },
      },
      input.idempotencyKey,
    );
  }

  createPortalSession(input: { customerId: string; returnUrl: string }) {
    return this.call<StripePortalSession>(
      'POST',
      '/v1/billing_portal/sessions',
      { customer: input.customerId, return_url: input.returnUrl },
      crypto.randomUUID(),
    );
  }

  retrieveSubscription(id: string) {
    return this.call<StripeSubscription>(
      'GET',
      `/v1/subscriptions/${encodeURIComponent(id)}`,
    );
  }

  updateSubscriptionQuantity(input: {
    subscriptionId: string;
    itemId: string;
    quantity: number;
    idempotencyKey: string;
  }) {
    return this.call<StripeSubscription>(
      'POST',
      `/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`,
      {
        items: [{ id: input.itemId, quantity: input.quantity }],
        proration_behavior: 'create_prorations',
      },
      input.idempotencyKey,
    );
  }

  async createMeterEvent(input: MeterEventInput): Promise<void> {
    await this.call(
      'POST',
      '/v1/billing/meter_events',
      {
        event_name: input.eventName,
        identifier: input.identifier,
        timestamp: input.timestamp,
        payload: {
          stripe_customer_id: input.customerId,
          value: String(input.value),
        },
      },
      input.identifier,
    );
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    params?: Form,
    idempotencyKey?: string,
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.secretKey}`,
    };
    let body: string | undefined;
    if (method === 'POST') {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = formEncode(params ?? {});
      if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    }
    let res: Response;
    try {
      res = await this.fetcher(`${this.base}${path}`, {
        method,
        headers,
        body,
      });
    } catch {
      throw new CloudError(502, 'billing.stripe', 'Stripe is unreachable');
    }
    const text = await res.text();
    if (!res.ok) {
      // Stripe's message names the parameter, never a key.
      let message = `Stripe answered ${res.status}`;
      try {
        const m = (JSON.parse(text) as { error?: { message?: string } }).error
          ?.message;
        if (m) message = m;
      } catch {
        // not JSON: keep the status
      }
      throw new CloudError(502, 'billing.stripe', message);
    }
    return JSON.parse(text) as T;
  }
}
