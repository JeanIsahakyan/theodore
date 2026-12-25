/**
 * An in-memory Stripe for tests and local dev: test-mode ids (`cus_…`,
 * `cs_test_…`, `sub_…`, `si_…`, `bps_…`), idempotency keys honoured, meter
 * events deduplicated by `identifier` like Stripe does.
 */
import { CloudError } from '../errors';
import type {
  CheckoutSessionInput,
  MeterEventInput,
  StripeApi,
  StripeCheckoutSession,
  StripeCustomer,
  StripePortalSession,
  StripeSubscription,
} from './stripe';

export class FakeStripe implements StripeApi {
  customers = new Map<string, StripeCustomer>();
  sessions = new Map<string, StripeCheckoutSession & CheckoutSessionInput>();
  subscriptions = new Map<string, StripeSubscription>();
  /** Accepted meter events (a duplicate identifier is not added). */
  meterEvents: MeterEventInput[] = [];
  calls: string[] = [];
  /** Set: the next call throws this (then it is cleared). */
  failNext: CloudError | null = null;
  private seq = 0;
  private byKey = new Map<string, unknown>();

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}${String(this.seq).padStart(6, '0')}`;
  }

  private enter(call: string) {
    this.calls.push(call);
    const f = this.failNext;
    if (f) {
      this.failNext = null;
      throw f;
    }
  }

  private once<T>(key: string, make: () => T): T {
    if (this.byKey.has(key)) return this.byKey.get(key) as T;
    const v = make();
    this.byKey.set(key, v);
    return v;
  }

  async createCustomer(input: { orgId: string; idempotencyKey: string }) {
    this.enter(`createCustomer ${input.orgId}`);
    return this.once(`customer:${input.idempotencyKey}`, () => {
      const c = { id: this.id('cus_test'), metadata: { org_id: input.orgId } };
      this.customers.set(c.id, c);
      return c;
    });
  }

  async createCheckoutSession(input: CheckoutSessionInput) {
    this.enter(`createCheckoutSession ${input.customerId}`);
    if (!this.customers.has(input.customerId)) {
      throw new CloudError(502, 'billing.stripe', 'No such customer');
    }
    return this.once(`session:${input.idempotencyKey}`, () => {
      const id = this.id('cs_test_');
      const s = {
        ...input,
        id,
        object: 'checkout.session' as const,
        mode: 'subscription' as const,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        customer: input.customerId,
        subscription: null,
        client_reference_id: input.orgId,
        metadata: { org_id: input.orgId },
      };
      this.sessions.set(id, s);
      return s;
    });
  }

  async createPortalSession(input: { customerId: string; returnUrl: string }) {
    this.enter(`createPortalSession ${input.customerId}`);
    const id = this.id('bps_test_');
    const s: StripePortalSession = {
      id,
      url: `https://billing.stripe.com/p/session/${id}`,
    };
    return s;
  }

  async retrieveSubscription(id: string) {
    this.enter(`retrieveSubscription ${id}`);
    const s = this.subscriptions.get(id);
    if (!s) throw new CloudError(502, 'billing.stripe', 'No such subscription');
    return structuredClone(s);
  }

  async updateSubscriptionQuantity(input: {
    subscriptionId: string;
    itemId: string;
    quantity: number;
    idempotencyKey: string;
  }) {
    this.enter(
      `updateSubscriptionQuantity ${input.subscriptionId} ${input.quantity}`,
    );
    const s = this.subscriptions.get(input.subscriptionId);
    const item = s?.items.data.find((i) => i.id === input.itemId);
    if (!s || !item) {
      throw new CloudError(502, 'billing.stripe', 'No such subscription item');
    }
    item.quantity = input.quantity;
    return structuredClone(s);
  }

  async createMeterEvent(input: MeterEventInput) {
    this.enter(`createMeterEvent ${input.identifier}`);
    if (this.meterEvents.some((e) => e.identifier === input.identifier)) return;
    this.meterEvents.push(input);
  }

  /**
   * What paying does: a subscription from the session's line items, the
   * session completed. Returns both (the webhook test sends the events).
   */
  completeCheckout(
    sessionId: string,
    period: { start: number; end: number },
  ): { session: StripeCheckoutSession; subscription: StripeSubscription } {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`no session ${sessionId}`);
    const sub: StripeSubscription = {
      id: this.id('sub_test'),
      object: 'subscription',
      customer: s.customerId,
      status: 'active',
      metadata: { org_id: s.orgId },
      items: {
        data: s.lineItems.map((l) => ({
          id: this.id('si_test'),
          quantity: l.quantity,
          price: { id: l.price },
          current_period_start: period.start,
          current_period_end: period.end,
        })),
      },
    };
    this.subscriptions.set(sub.id, sub);
    s.subscription = sub.id;
    return { session: structuredClone(s), subscription: structuredClone(sub) };
  }
}
