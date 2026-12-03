import { useEffect, useState, type ReactNode } from 'react';
import { PLANS } from '@plans';
import { ButtonLink, Container, TextLink } from '../components/ui';
import { PRICING_LIVE } from '../pricing/live';
import {
  bannerText,
  checkoutFromSearch,
  upgradeUrl,
  type CheckoutResult,
} from '../pricing/checkout';
import { formatUsd } from '../pricing/format';
import { LARGE_WEIGHT, comparison, plans, priceOf } from '../pricing/table';

const TAGLINES: Record<string, string> = {
  free: 'Everything local, and a taste of the cloud.',
  pro: 'For one person who lives in their agents.',
  team: 'One organization, pooled cloud hours, shared setup.',
};

/** The checkout banner: read in the browser, so the prerendered page is the
 *  same for everyone. */
function CheckoutBanner() {
  const [result, setResult] = useState<CheckoutResult | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reads the address once the browser has it
    setResult(checkoutFromSearch(window.location.search));
  }, []);
  if (!result) return null;
  return (
    <div
      role="status"
      className="mt-8 rounded-xl bg-default px-4 py-3 text-[15px] shadow-[inset_0_0_0_1px_var(--separator)]"
    >
      {bannerText(result, PLANS.pro.name)}
    </div>
  );
}

function PlanCard({ id }: { id: 'free' | 'pro' | 'team' }) {
  const p = PLANS[id];
  const price = priceOf(p);
  const featured = id === 'pro';
  return (
    <div
      className={`flex flex-col gap-5 rounded-2xl bg-surface p-6 ${featured ? 'shadow-[inset_0_0_0_2px_var(--accent)]' : 'shadow-[inset_0_0_0_1px_var(--separator)]'}`}
    >
      <div>
        <h2 className="text-xl font-semibold">{p.name}</h2>
        <p className="mt-1 min-h-10 text-[15px] text-ink-2">{TAGLINES[id]}</p>
      </div>
      <p className="flex items-baseline gap-2">
        <span className="text-4xl font-semibold tracking-tight">
          {price.amount}
        </span>
        <span className="text-[15px] text-ink-2">{price.unit}</span>
      </p>
      {id === 'free' ? (
        <ButtonLink href="/download" tone="secondary">
          Download
        </ButtonLink>
      ) : (
        <ButtonLink href={upgradeUrl(id)} tone="primary">
          Get {p.name}
        </ButtonLink>
      )}
    </div>
  );
}

const FAQ: { q: string; a: ReactNode }[] = [
  {
    q: "What's a cloud hour?",
    a: (
      <>
        An hour a cloud space is running on one of our machines, counted by the
        minute. Your own computer costs nothing. A large machine counts as{' '}
        {LARGE_WEIGHT} included hours for every hour it runs.
      </>
    ),
  },
  {
    q: 'What happens at the limit?',
    a: (
      <>
        On Free, cloud spaces stop when the month's hours are used; local work
        and your phone carry on. On Pro and Team nothing stops: hours past the
        included ones are billed at {formatUsd(PLANS.pro.overageCentsPerHour)}{' '}
        per hour ({formatUsd(PLANS.team.overageCentsPerHour)} on Team).
      </>
    ),
  },
  {
    q: 'Can I buy a plan on my iPhone?',
    a: (
      <>
        Plans are bought on the web. The iOS app shows which plan you are on and
        how much you have used, and nothing more.
      </>
    ),
  },
  {
    q: 'Is there a self-hosted option?',
    a: (
      <>
        The cloud's source is open under the Functional Source License; Team
        includes a licence for running it yourself, on request.
      </>
    ),
  },
];

/** /pricing before plans launch: no prices, no buttons. */
function ComingSoon() {
  return (
    <div className="py-14 md:py-20">
      <Container>
        <h1 className="text-4xl font-semibold tracking-tight text-balance md:text-5xl">
          Pricing
        </h1>
        <p className="mt-4 max-w-[62ch] text-[18px] leading-relaxed text-ink-2 md:text-xl">
          Coming soon. Everything local, and your agents on your own Claude,
          Codex or Gemini subscription, are free, forever.
        </p>
        <p className="mt-6">
          <TextLink href="/download">Download Theodore</TextLink>.
        </p>
      </Container>
    </div>
  );
}

export function Pricing({ live = PRICING_LIVE }: { live?: boolean } = {}) {
  if (!live) return <ComingSoon />;
  const groups = comparison();
  const columns = plans();
  return (
    <div className="py-14 md:py-20">
      <Container>
        <h1 className="text-4xl font-semibold tracking-tight text-balance md:text-5xl">
          Pricing
        </h1>
        <p className="mt-4 max-w-[62ch] text-[18px] leading-relaxed text-ink-2 md:text-xl">
          Everything local, and your agents on your own Claude, Codex or Gemini
          subscription, are free, forever. You pay for what runs in our cloud.
        </p>
        <CheckoutBanner />

        <div className="mt-12 grid grid-cols-1 gap-5 md:grid-cols-3">
          {columns.map((p) => (
            <PlanCard key={p.id} id={p.id} />
          ))}
        </div>

        <h2 className="mt-20 text-2xl font-semibold tracking-tight">
          Compare plans
        </h2>
        <div className="mt-6 overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-start text-[15px]">
            <thead>
              <tr>
                <th scope="col" className="w-[34%] py-3 pe-4 text-start">
                  <span className="sr-only">Feature</span>
                </th>
                {columns.map((p) => (
                  <th
                    key={p.id}
                    scope="col"
                    className="px-3 py-3 text-start font-semibold"
                  >
                    {p.name}
                  </th>
                ))}
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g.title}>
                <tr>
                  <th
                    colSpan={columns.length + 1}
                    scope="colgroup"
                    className="pt-8 pb-2 text-start text-[13px] font-semibold uppercase tracking-wide text-ink-2"
                  >
                    {g.title}
                  </th>
                </tr>
                {g.rows.map((r) => (
                  <tr key={r.label} className="border-t border-separator">
                    <th
                      scope="row"
                      className="py-3 pe-4 text-start font-normal text-ink-2"
                    >
                      {r.label}
                    </th>
                    {r.cells.map((c, i) => (
                      <td key={columns[i]!.id} className="px-3 py-3 align-top">
                        {c}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>

        <h2 className="mt-20 text-2xl font-semibold tracking-tight">
          Questions
        </h2>
        <dl className="mt-6 grid grid-cols-1 gap-8 md:grid-cols-2">
          {FAQ.map((f) => (
            <div key={f.q}>
              <dt className="text-[17px] font-semibold">{f.q}</dt>
              <dd className="mt-1.5 max-w-[56ch] text-[15.5px] leading-relaxed text-ink-2">
                {f.a}
              </dd>
            </div>
          ))}
        </dl>
        <p className="mt-12 text-[15px] text-ink-2">
          Not sure which one?{' '}
          <TextLink href="/download">Start with Free</TextLink>.
        </p>
      </Container>
    </div>
  );
}
