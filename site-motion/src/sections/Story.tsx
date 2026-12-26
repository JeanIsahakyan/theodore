import { useRef, useSyncExternalStore, type ReactNode } from 'react';
import { reducedMotion, useScrollProgress } from '../hooks';
import { Eyebrow } from '../ui';

/** The agents Theodore runs, as a giant band. Text only: the names are the claim. */
export function Marquee() {
  const row = (
    <div className="flex shrink-0 items-center" aria-hidden>
      {['Claude Code', 'Codex', 'Gemini CLI'].map((n) => (
        <span key={n} className="flex items-center">
          <span className="px-[4vw] text-[clamp(3rem,11vw,9.5rem)] font-normal leading-none tracking-[-0.05em] text-white/90">
            {n}
          </span>
          <span className="accent text-[clamp(2rem,6vw,5rem)]">&amp;</span>
        </span>
      ))}
    </div>
  );
  return (
    <section
      aria-label="Works with Claude Code, Codex and Gemini CLI"
      className="relative overflow-hidden border-y border-line py-10 md:py-14"
    >
      <p className="sr-only">
        Runs Claude Code, Codex and Gemini CLI, your own installs, signed in to
        your own accounts.
      </p>
      <div className="marquee-track">
        {row}
        {row}
      </div>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 w-[12vw] bg-gradient-to-r from-[#07080a] to-transparent"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 right-0 w-[12vw] bg-gradient-to-l from-[#07080a] to-transparent"
      />
    </section>
  );
}

const MANIFESTO =
  'Agents now write more code than people can read. Review is the bottleneck. So Theodore regroups the diff by meaning, and you read it as the steps the change takes.';

/** A paragraph that is read at scroll pace: each word's opacity follows the scroll. */
export function Manifesto() {
  const root = useRef<HTMLElement>(null);
  useScrollProgress(root, { from: 0.85, to: 0.15 });
  const words = MANIFESTO.split(' ');
  return (
    <section
      ref={root}
      aria-label="Why Theodore"
      className="px-5 py-28 sm:px-8 md:py-44 lg:px-16"
      style={{ ['--p' as string]: 1 }}
    >
      <div className="mx-auto max-w-[1100px]">
        <p className="label mb-8">Why</p>
        <p className="text-[clamp(1.75rem,4.6vw,4rem)] font-normal leading-[1.08] tracking-[-0.035em]">
          {words.map((w, i) => (
            <span key={i}>
              <span
                className="mword"
                style={{
                  ['--i' as string]: i,
                  ['--n' as string]: words.length,
                }}
              >
                {w}
              </span>{' '}
            </span>
          ))}
        </p>
      </div>
    </section>
  );
}

type Chapter = {
  id: string;
  n: string;
  eyebrow: string;
  title: string;
  accent: string;
  body: string;
  points: string[];
  visual: ReactNode;
};

function Shot({ src, alt }: { src: string; alt: string }) {
  return (
    <div
      className="overflow-hidden rounded-[16px] md:rounded-[24px]"
      style={{
        boxShadow:
          '0 0 0 1px rgb(255 255 255 / 0.11), 0 40px 90px -30px rgb(12 91 192 / 0.3), 0 24px 50px -20px rgb(0 0 0 / 0.8)',
      }}
    >
      <img
        src={src}
        width={3040}
        height={1864}
        alt={alt}
        loading="lazy"
        decoding="async"
        className="block h-auto w-full"
      />
    </div>
  );
}

/** Devices, and the cloud that only relays between them (docs/fleet.md). */
function Devices() {
  const node = (
    x: number,
    y: number,
    w: number,
    label: string,
    sub: string,
  ) => (
    <g>
      <rect
        x={x}
        y={y}
        width={w}
        height="84"
        rx="26"
        fill="rgb(255 255 255 / 0.06)"
        stroke="rgb(255 255 255 / 0.14)"
      />
      <text
        x={x + w / 2}
        y={y + 37}
        textAnchor="middle"
        fill="#f2f3f5"
        fontSize="25"
        fontWeight="500"
      >
        {label}
      </text>
      <text
        x={x + w / 2}
        y={y + 64}
        textAnchor="middle"
        fill="rgb(242 243 245 / 0.7)"
        fontSize="18"
      >
        {sub}
      </text>
    </g>
  );
  return (
    <svg
      viewBox="0 0 600 420"
      className="h-auto w-full"
      role="img"
      aria-label="Your phone and your computers are connected through the Theodore cloud, which only relays messages; each computer decides what to run."
    >
      <g
        stroke="#8dbbf0"
        strokeOpacity="0.55"
        strokeWidth="1.5"
        strokeDasharray="5 7"
        fill="none"
      >
        <path d="M150 124 C 150 180, 250 170, 290 204" />
        <path d="M450 124 C 450 180, 350 170, 310 204" />
        <path d="M300 288 L 300 322" />
      </g>
      {node(30, 40, 240, 'Your phone', 'follows and answers')}
      {node(330, 40, 240, 'Your Mac', 'runs the agents')}
      <g>
        <rect
          x="180"
          y="204"
          width="240"
          height="84"
          rx="42"
          fill="rgb(63 134 214 / 0.16)"
          stroke="#8dbbf0"
          strokeOpacity="0.6"
        />
        <text
          x="300"
          y="241"
          textAnchor="middle"
          fill="#f2f3f5"
          fontSize="25"
          fontWeight="500"
        >
          Theodore cloud
        </text>
        <text
          x="300"
          y="268"
          textAnchor="middle"
          fill="rgb(242 243 245 / 0.75)"
          fontSize="18"
        >
          only relays
        </text>
      </g>
      {node(180, 322, 240, 'Your Linux box', 'runs spaces too')}
    </svg>
  );
}

const CHAPTERS: Chapter[] = [
  {
    id: 'spaces',
    n: '01',
    eyebrow: 'Spaces',
    title: 'One change, one space.',
    accent: 'As many as you like.',
    body: 'A space is a fresh worktree on its own branch. The agent writes the change there while you watch the live diff and keep talking. Claude Code, Codex or Gemini CLI, picked per space.',
    points: [
      'Your own checkout stays untouched.',
      'An agent can split the work into sub-spaces, wait for them and merge them back.',
      'Every turn is a checkpoint. Open PR squashes them into one commit by you.',
    ],
    visual: (
      <Shot
        src="/shots/12-space.webp"
        alt="A Theodore space: the conversation with the agent beside the live diff of its worktree, with an Open PR button"
      />
    ),
  },
  {
    id: 'review',
    n: '02',
    eyebrow: 'Review',
    title: 'Read a pull request as the steps it takes,',
    accent: 'not the files it touches.',
    body: 'A diff in file order hides the story: the model, the API that uses it and its tests sit far apart. Your agent regroups it by meaning, and Theodore keeps track of what you have read.',
    points: [
      'Titled groups in reading order, each with its why, its risk and a checklist.',
      'After a push, only the new or changed hunks are flagged.',
      'Findings stay in the app. You decide what goes out, as one review.',
    ],
    visual: (
      <Shot
        src="/shots/03-review-grouped.webp"
        alt="Theodore's review screen: a pull request grouped into titled steps, each with a why, a risk and a progress line"
      />
    ),
  },
  {
    id: 'phone',
    n: '03',
    eyebrow: 'Your phone',
    title: 'Your phone is the remote.',
    accent: 'Your computers do the work.',
    body: 'Theodore Code for iPhone, Android and the web follows the spaces on your computers, and answers the questions their agents ask. The Theodore cloud only relays between your devices.',
    points: [
      'Start a space on any of your computers, follow it, steer it.',
      'Every device has its own key and every message is signed.',
      'A computer runs only what a device you trust asked for.',
    ],
    visual: <Devices />,
  },
];

function ChapterText({ c }: { c: Chapter }) {
  return (
    <div>
      <Eyebrow n={c.n}>{c.eyebrow}</Eyebrow>
      <h2 className="mt-6 max-w-[18ch] text-[clamp(2rem,4.2vw,3.9rem)] font-normal leading-[1.02] tracking-[-0.045em] text-balance">
        {c.title} <span className="accent">{c.accent}</span>
      </h2>
      <p className="mt-6 max-w-[34rem] text-[16px] leading-relaxed text-fg-60 md:text-[17px]">
        {c.body}
      </p>
      <ul className="mt-7 max-w-[34rem] space-y-3">
        {c.points.map((p) => (
          <li
            key={p}
            className="flex gap-3 text-[15px] leading-snug text-fg-80"
          >
            <span
              aria-hidden
              className="mt-[0.5em] size-1.5 shrink-0 rounded-full bg-brand-ink"
            />
            {p}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The pinned stage (desktop): one long runway, a sticky viewport, three chapters
 * crossfading by the runway's scroll progress. On phones and tablets the same
 * three chapters stack as plain sections: no pin, nothing hidden.
 */
const subscribeWide = (cb: () => void) => {
  const m = matchMedia('(min-width: 1024px)');
  m.addEventListener('change', cb);
  return () => m.removeEventListener('change', cb);
};
const isWide = () => matchMedia('(min-width: 1024px)').matches;

export function Chapters() {
  const wide = useSyncExternalStore(subscribeWide, isWide, () => false);
  // Reduced motion gets the stacked chapters too: nothing pinned, nothing hidden.
  return wide && !reducedMotion() ? <Pinned /> : <Stacked />;
}

function Pinned() {
  const runway = useRef<HTMLDivElement>(null);
  useScrollProgress(runway, { pin: true });
  return (
    <>
      <div
        ref={runway}
        className="pin relative h-[360vh]"
        style={{ ['--p' as string]: 0 }}
      >
        {/* nav anchors: each lands where its chapter is centred (p = c / 2) */}
        {CHAPTERS.map((c, i) => (
          <div
            key={c.id}
            id={c.id}
            aria-hidden
            className="pointer-events-none absolute left-0 h-px"
            style={{ top: `calc((360vh - 100svh) * ${i / 2})` }}
          />
        ))}
        <div className="sticky top-0 flex h-[100svh] min-h-[640px] items-center overflow-x-clip px-16">
          <div className="mx-auto grid w-full max-w-[1320px] grid-cols-[minmax(0,5fr)_minmax(0,7fr)] items-center gap-16">
            <div className="grid">
              {CHAPTERS.map((c, i) => (
                <div
                  key={c.id}
                  className="chapter col-start-1 row-start-1"
                  style={{ ['--c' as string]: i }}
                >
                  <ChapterText c={c} />
                </div>
              ))}
            </div>
            <div className="relative grid">
              {CHAPTERS.map((c, i) => (
                <div
                  key={c.id}
                  className="chapter col-start-1 row-start-1 self-center"
                  style={{ ['--c' as string]: i }}
                >
                  {c.visual}
                </div>
              ))}
            </div>
          </div>
          <div
            aria-hidden
            className="absolute bottom-10 left-16 flex items-center gap-3"
          >
            {CHAPTERS.map((c, i) => (
              <span
                key={c.id}
                className="chapter-tick label"
                style={{ ['--c' as string]: i }}
              >
                {c.n}
              </span>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

function Stacked() {
  return (
    <div className="space-y-28 px-5 pb-28 sm:px-8 md:space-y-40">
      {CHAPTERS.map((c) => (
        <section
          key={c.id}
          id={c.id}
          className="mx-auto max-w-[760px] scroll-mt-24"
        >
          <ChapterText c={c} />
          <div className="mt-10" data-reveal>
            {c.visual}
          </div>
        </section>
      ))}
    </div>
  );
}
