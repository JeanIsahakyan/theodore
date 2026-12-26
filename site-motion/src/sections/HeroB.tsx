import { useEffect, useRef, useState, type ReactNode } from 'react';
import { reducedMotion } from '../hooks';
import { HeroText } from './Hero';

/** How long each beat of the loop lasts (ms). */
const BEATS = [1400, 1900, 1700, 2400, 1500, 3200];
const LAST = BEATS.length - 1;

/**
 * Hero B, "the work continues": the app and the phone side by side, a short
 * looped sequence in HTML. An agent writes in a space, a sub-space appears in
 * the tree, the phone gets the agent's question, the answer goes back. It plays
 * only while on screen; with reduced motion it rests on its last frame.
 */
function useBeat() {
  const root = useRef<HTMLDivElement>(null);
  const [beat, setBeat] = useState(LAST);
  useEffect(() => {
    const el = root.current;
    if (!el || reducedMotion()) return;
    let on = false,
      b = 0,
      timer = 0;
    const step = () => {
      setBeat(b);
      timer = window.setTimeout(() => {
        b = (b + 1) % BEATS.length;
        step();
      }, BEATS[b]);
    };
    const io = new IntersectionObserver(([e]) => {
      const now = !!e?.isIntersecting && !document.hidden;
      if (now && !on) {
        b = 0;
        step();
      } else if (!now) clearTimeout(timer);
      on = now;
    });
    io.observe(el);
    return () => {
      io.disconnect();
      clearTimeout(timer);
    };
  }, []);
  return [root, beat] as const;
}

/** Appears at `from`, rests after. Space is always reserved, so nothing shifts. */
function At({
  beat,
  from,
  children,
  className = '',
}: {
  beat: number;
  from: number;
  children: ReactNode;
  className?: string;
}) {
  const on = beat >= from;
  return (
    <div
      className={`transition-[opacity,transform] duration-500 ease-out motion-reduce:transition-none ${className}`}
      style={{
        opacity: on ? 1 : 0,
        transform: on ? 'none' : 'translateY(8px)',
      }}
    >
      {children}
    </div>
  );
}

export function HeroB() {
  const [root, beat] = useBeat();
  const waiting = beat === 3 || beat === 4;
  return (
    <header
      id="top"
      className="relative flex min-h-[100svh] items-center overflow-x-clip px-5 pb-16 pt-28 sm:px-8 lg:px-16"
    >
      <div className="mx-auto grid w-full max-w-[1320px] grid-cols-1 items-center gap-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-14">
        <HeroText />
        <figure className="rise m-0" style={{ ['--i' as string]: 5 }}>
          <div
            ref={root}
            className="grid grid-cols-1 items-end gap-4 sm:grid-cols-[minmax(0,1fr)_220px] md:gap-6"
          >
            {/* the app */}
            <div
              className="overflow-hidden rounded-[18px] bg-[#101216] md:rounded-[22px]"
              style={{
                boxShadow:
                  '0 0 0 1px rgb(255 255 255 / 0.12), 0 40px 80px -30px rgb(12 91 192 / 0.35), 0 24px 50px -20px rgb(0 0 0 / 0.8)',
              }}
              role="img"
              aria-label="Illustration of a Theodore window: an agent writes in a space and a sub-space appears in the tree"
            >
              <div className="flex items-center gap-1.5 border-b border-line px-4 py-3">
                <span className="size-2.5 rounded-full bg-white/15" />
                <span className="size-2.5 rounded-full bg-white/15" />
                <span className="size-2.5 rounded-full bg-white/15" />
                <span className="ml-3 text-[12px] text-fg-60">
                  Add free shipping note to cart
                </span>
              </div>
              <div className="grid min-h-[300px] grid-cols-1 md:grid-cols-[170px_minmax(0,1fr)]">
                <div className="border-b border-line p-4 md:border-b-0 md:border-r">
                  <p className="text-[12px] text-fg-40">Spaces</p>
                  <ul className="mt-3 space-y-2 text-[13px]">
                    <li className="flex items-center gap-2 text-fg">
                      <Dot warn={waiting} />
                      Add free shipping note to cart
                    </li>
                    <li>
                      <At
                        beat={beat}
                        from={2}
                        className="flex items-center gap-2 pl-4 text-fg-80"
                      >
                        {beat >= 5 ? <Check /> : <Dot />}
                        Update the cart tests
                      </At>
                    </li>
                  </ul>
                </div>
                <div className="space-y-3 p-4 text-[13px] leading-relaxed">
                  <div className="ml-auto w-fit max-w-[85%] rounded-2xl bg-white/[0.07] px-3.5 py-2 text-fg-80">
                    Show a free shipping note on the cart.
                  </div>
                  <div className="text-fg-80">
                    {beat < 1 ? (
                      <span className="text-fg-60">
                        Reading the cart page&hellip;
                      </span>
                    ) : (
                      'I added the note to the cart page and split the tests into a sub-space.'
                    )}
                  </div>
                  <At beat={beat} from={1}>
                    <div className="overflow-hidden rounded-lg font-mono text-[12px] leading-5">
                      <div className="bg-[#3fb950]/10 px-3 text-[#7ee08f]">
                        + &lt;FreeShippingNote /&gt;
                      </div>
                      <div className="bg-[#3fb950]/10 px-3 text-[#7ee08f]">
                        + showNote(subtotal)
                      </div>
                    </div>
                  </At>
                  <div className="grid">
                    <At
                      beat={beat}
                      from={3}
                      className="col-start-1 row-start-1"
                    >
                      <div
                        className="flex w-fit items-center gap-2 rounded-full bg-[#f5a524]/12 px-3 py-1.5 text-[12px] text-[#f5c36a] transition-opacity duration-300"
                        style={{ opacity: waiting ? 1 : 0 }}
                      >
                        <Dot warn /> Waiting for your answer
                      </div>
                    </At>
                    <At
                      beat={beat}
                      from={5}
                      className="col-start-1 row-start-1"
                    >
                      <div className="space-y-2">
                        <div className="text-fg-80">
                          Answered from your phone: Cart only. Continuing.
                        </div>
                        <span className="inline-flex min-h-8 items-center rounded-full bg-brand px-3.5 text-[12px] font-medium text-white">
                          Open PR
                        </span>
                      </div>
                    </At>
                  </div>
                </div>
              </div>
            </div>
            {/* the phone */}
            <div
              className="mx-auto w-[220px] rounded-[34px] bg-[#16181d] p-2"
              style={{
                boxShadow:
                  '0 0 0 1px rgb(255 255 255 / 0.14), 0 30px 60px -20px rgb(0 0 0 / 0.8)',
              }}
              role="img"
              aria-label="Illustration of the phone: a question from the agent with two answers, then a confirmation"
            >
              <div className="flex min-h-[300px] flex-col rounded-[28px] bg-[#0b0c0f] px-3.5 pb-4 pt-6 text-[13px]">
                <div className="mx-auto mb-5 h-1 w-10 rounded-full bg-white/15" />
                <At
                  beat={beat}
                  from={3}
                  className="rounded-2xl bg-white/[0.08] p-3.5"
                >
                  <p className="text-[12px] text-fg-60">
                    Add free shipping note to cart
                  </p>
                  <p className="mt-1.5 leading-snug text-fg">
                    Cart page only, or checkout too?
                  </p>
                  <div className="mt-3 flex gap-2">
                    <span
                      className={`flex min-h-9 flex-1 items-center justify-center rounded-full text-[12px] font-medium transition-colors duration-300 ${beat >= 4 ? 'bg-brand text-white' : 'bg-white/10 text-fg'}`}
                    >
                      Cart only
                    </span>
                    <span className="flex min-h-9 flex-1 items-center justify-center rounded-full bg-white/10 text-[12px] font-medium text-fg-80">
                      Both
                    </span>
                  </div>
                </At>
                <At
                  beat={beat}
                  from={5}
                  className="mt-3 flex items-center gap-2 px-1 text-[12px] text-fg-80"
                >
                  <Check /> Sent to your Mac
                </At>
              </div>
            </div>
          </div>
          <figcaption className="mt-5 text-[14px] text-fg-60">
            An illustration: an agent works, your phone answers its question.
          </figcaption>
        </figure>
      </div>
    </header>
  );
}

function Dot({ warn = false }: { warn?: boolean }) {
  return (
    <span
      aria-hidden
      className={`inline-block size-1.5 shrink-0 rounded-full ${warn ? 'bg-[#f5a524]' : 'bg-brand-ink'}`}
    />
  );
}
function Check() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden
      className="shrink-0 text-[#7ee08f]"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 8.5l3 3 7-7" />
    </svg>
  );
}
