import { useEffect, useState, type ReactNode } from 'react';
import { PLANS } from '@plans';
import { ButtonLink, Container, PageHead, TextLink } from '../components/ui';
import { CONTACT_EMAIL } from '../content/links';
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
      className="glass mt-8 rounded-2xl px-5 py-3.5 text-[15px]"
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
      data-reveal
      className={`glass flex flex-col gap-5 rounded-[28px] p-7 md:p-8 ${featured ? 'shadow-[inset_0_0_0_1.5px_var(--brand-ink)]' : ''}`}
    >
      <div>
        <h2 className="text-[28px] font-normal tracking-[-0.04em]">{p.name}</h2>
        <p className="accent mt-1 min-h-14 text-[22px] leading-tight">
          {TAGLINES[id]}
        </p>
      </div>
      <p className="flex items-baseline gap-2">
        <span className="text-5xl font-normal tracking-[-0.045em]">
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
      {id !== 'free' && (
        <a
          href={`mailto:${CONTACT_EMAIL}?subject=Theodore%20${p.name}`}
          className="press inline-flex min-h-11 items-center justify-center rounded-full text-[15px] font-medium text-fg-80 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.16)] transition-colors hover:bg-white/8 hover:text-white"
        >
          Contact us
        </a>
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
    <div className="pt-32 pb-20 md:pt-44 md:pb-28">
      <Container>
        <PageHead eyebrow="Plans" title="Pricing">
          Coming soon. Everything local, and your agents on your own Claude,
          Codex or Gemini subscription, are free, forever.
        </PageHead>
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
    <div className="pt-32 pb-20 md:pt-44 md:pb-28">
      <Container>
        <PageHead eyebrow="Plans" title="Pricing">
          Everything local, and your agents on your own Claude, Codex or Gemini
          subscription, are free, forever. You pay for what runs in our cloud.
        </PageHead>
        <CheckoutBanner />

        <div className="mt-12 grid grid-cols-1 gap-5 md:grid-cols-3">
          {columns.map((p) => (
            <PlanCard key={p.id} id={p.id} />
          ))}
        </div>

        <h2 className="mt-24 text-[clamp(1.8rem,3.6vw,2.8rem)] font-normal leading-none tracking-[-0.04em]">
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
                    className="px-3 py-3 text-start font-medium"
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
                    className="label pt-9 pb-2 text-start font-normal"
                  >
                    {g.title}
                  </th>
                </tr>
                {g.rows.map((r) => (
                  <tr key={r.label} className="border-t border-line">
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

        <h2 className="mt-24 text-[clamp(1.8rem,3.6vw,2.8rem)] font-normal leading-none tracking-[-0.04em]">
          Questions
        </h2>
        <dl className="mt-6 grid grid-cols-1 gap-8 md:grid-cols-2">
          {FAQ.map((f) => (
            <div key={f.q}>
              <dt className="text-[18px] font-medium tracking-[-0.02em]">
                {f.q}
              </dt>
              <dd className="mt-2 max-w-[56ch] text-[15.5px] leading-relaxed text-fg-60">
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
