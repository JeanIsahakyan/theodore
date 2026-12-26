/**
 * The home page: a dark, cinematic landing (src/home/). It brings its own nav
 * and footer (App.tsx leaves the site's out for `/`), with the same links.
 */
import { usePageData } from '../app/data';
import { Nav, Reel } from '../home/Hero';
import { HeroA } from '../home/HeroA';
import { useRevealAll } from '../home/hooks';
import { Close, Footer, More, Plans } from '../home/Rest';
import { Chapters, Manifesto, Marquee } from '../home/Story';

export function Home() {
  const { year } = usePageData();
  useRevealAll();
  return (
    <div className="mh">
      <Nav />
      <main>
        <HeroA />
        <Reel />
        <Marquee />
        <Manifesto />
        <Chapters />
        <More />
        <Plans />
        <Close />
      </main>
      <Footer year={year} />
      <div className="grain" aria-hidden />
    </div>
  );
}
