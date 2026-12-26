import { useEffect, useRef } from 'react';
import { reducedMotion } from '../hooks';
import { HeroText } from './Hero';

const SRC = '/shots/12-space.webp';
const ZOOM = 2.3;
const GAP = 0.3; // between the two lenses, in lens radii
// Where the glasses rest (fractions of the picture): over the code in the diff, not the chat.
const REST_X = 0.72;
const REST_Y = 0.36;

/**
 * Hero A, "reading glasses": the real product (a space: the agent's reply
 * beside its diff) with the pince-nez resting on it. Its two lenses magnify
 * what is under them. On a desktop the glasses follow the pointer; on a phone
 * they rest in a fixed spot, as with reduced motion.
 */
export function HeroA() {
  const box = useRef<HTMLDivElement>(null);
  const rig = useRef<HTMLDivElement>(null);
  const lenses = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    const el = box.current;
    const rg = rig.current;
    if (!el || !rg) return;
    const fine = matchMedia('(hover: hover) and (pointer: fine)').matches;
    // Reduced motion and touch screens: static, in the rest spot.
    const still = reducedMotion() || !fine;
    let W = 0,
      H = 0,
      r = 0;
    let px: number | null = null,
      py = 0; // pointer in box coordinates, while it is over the box
    let gx = 0,
      gy = 0,
      raf = 0,
      visible = true;

    const measure = () => {
      const b = el.getBoundingClientRect();
      W = b.width;
      H = b.height;
      r = Math.max(40, Math.min(104, W * 0.115));
      const half = r * (2 + GAP / 2);
      rg.style.width = `${half * 2}px`;
      rg.style.height = `${r * 2}px`;
      lenses.current.forEach((l, i) => {
        if (!l) return;
        l.style.width = l.style.height = `${r * 2}px`;
        l.style.left = `${i * r * (2 + GAP)}px`;
        l.style.backgroundSize = `${W * ZOOM}px auto`;
      });
    };

    const place = () => {
      const half = r * (2 + GAP / 2);
      let tx: number, ty: number;
      if (still) {
        tx = W * REST_X;
        ty = H * REST_Y;
      } else if (px !== null) {
        tx = px;
        ty = py;
      } else {
        // the pointer left: glide back to rest
        tx = W * REST_X;
        ty = H * REST_Y;
      }
      tx = Math.min(W - half, Math.max(half, tx));
      ty = Math.min(H - r, Math.max(r, ty));
      if (still) {
        gx = tx;
        gy = ty;
      } else {
        gx += (tx - gx) * 0.09;
        gy += (ty - gy) * 0.09;
      }
      rg.style.transform = `translate3d(${gx - half}px, ${gy - r}px, 0)`;
      lenses.current.forEach((l, i) => {
        if (!l) return;
        const cx = gx - half + r + i * r * (2 + GAP);
        l.style.backgroundPosition = `${r - cx * ZOOM}px ${r - gy * ZOOM}px`;
      });
    };

    const tick = () => {
      place();
      raf = visible && !still ? requestAnimationFrame(tick) : 0;
    };
    const start = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };

    measure();
    gx = W * REST_X;
    gy = H * REST_Y;
    place();
    if (still) {
      const ro = new ResizeObserver(() => {
        measure();
        gx = W * REST_X;
        gy = H * REST_Y;
        place();
      });
      ro.observe(el);
      return () => ro.disconnect();
    }

    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const io = new IntersectionObserver(([e]) => {
      visible = !!e?.isIntersecting;
      if (visible) start();
    });
    io.observe(el);
    const move = (e: PointerEvent) => {
      const b = el.getBoundingClientRect();
      px = e.clientX - b.left;
      py = e.clientY - b.top;
    };
    const leave = () => (px = null);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerleave', leave);
    start();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerleave', leave);
    };
  }, []);

  return (
    <header
      id="top"
      className="relative flex min-h-[100svh] items-center overflow-x-clip px-5 pb-16 pt-28 sm:px-8 lg:px-16"
    >
      <div className="mx-auto grid w-full max-w-[1320px] grid-cols-1 items-center gap-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-14">
        <HeroText />
        <figure className="rise m-0" style={{ ['--i' as string]: 5 }}>
          <div
            ref={box}
            className="relative overflow-hidden rounded-[16px] md:rounded-[24px]"
            style={{
              aspectRatio: '3040 / 1864',
              boxShadow:
                '0 0 0 1px rgb(255 255 255 / 0.12), 0 50px 100px -30px rgb(12 91 192 / 0.35), 0 24px 50px -20px rgb(0 0 0 / 0.8)',
            }}
          >
            <img
              src={SRC}
              width={3040}
              height={1864}
              alt="A Theodore space: the conversation with the agent beside the live diff of its worktree, with an Open PR button"
              className="absolute inset-0 block h-full w-full"
              fetchPriority="high"
              decoding="async"
            />
            <div
              ref={rig}
              aria-hidden
              className="pointer-events-none absolute left-0 top-0 will-change-transform"
              style={{ filter: 'drop-shadow(0 10px 18px rgb(0 0 0 / 0.45))' }}
            >
              {[0, 1].map((i) => (
                <div
                  key={i}
                  ref={(n) => {
                    lenses.current[i] = n;
                  }}
                  className="absolute top-0 rounded-full"
                  style={{
                    backgroundImage: `url(${SRC})`,
                    backgroundRepeat: 'no-repeat',
                    boxShadow:
                      'inset 0 0 0 1px rgb(255 255 255 / 0.5), inset 0 0 24px rgb(63 134 214 / 0.35)',
                  }}
                />
              ))}
              <Rim />
            </div>
          </div>
          <figcaption className="mt-5 text-[14px] text-fg-60">
            A space: the agent&rsquo;s reply beside its live diff. The glasses
            read closer.
          </figcaption>
        </figure>
      </div>
    </header>
  );
}

/** The pince-nez frame over the lenses: rims, bridge and glints, in lens radii (the box is 4.3 x 2). */
function Rim() {
  const W = 4 + GAP;
  const c2 = 3 + GAP;
  const line = {
    vectorEffect: 'non-scaling-stroke',
    strokeLinecap: 'round',
  } as const;
  return (
    <svg
      viewBox={`0 0 ${W} 2`}
      className="absolute inset-0 h-full w-full overflow-visible"
      aria-hidden
      fill="none"
      stroke="#fff"
    >
      <circle
        cx="1"
        cy="1"
        r="0.99"
        strokeWidth="3"
        strokeOpacity="0.92"
        {...line}
      />
      <circle
        cx={c2}
        cy="1"
        r="0.99"
        strokeWidth="3"
        strokeOpacity="0.92"
        {...line}
      />
      <path
        d={`M1.94 0.7 Q${W / 2} 0.36 ${W - 1.94} 0.7`}
        strokeWidth="5"
        {...line}
      />
      <path
        d="M0.3 0.62 A0.78 0.78 0 0 1 0.62 0.3"
        strokeWidth="3"
        strokeOpacity="0.8"
        {...line}
      />
      <path
        d={`M${c2 - 0.7} 0.62 A0.78 0.78 0 0 1 ${c2 - 0.38} 0.3`}
        strokeWidth="3"
        strokeOpacity="0.8"
        {...line}
      />
    </svg>
  );
}
