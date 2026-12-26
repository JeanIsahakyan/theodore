import { useRevealAll } from './hooks';
import { Nav, Reel } from './sections/Hero';
import { HeroA } from './sections/HeroA';
import { HeroB } from './sections/HeroB';
import { Close, Footer, More, Plans } from './sections/Rest';
import { Chapters, Manifesto, Marquee } from './sections/Story';

// ?hero=a (default) or ?hero=b: two takes on the first screen, to pick from.
const HERO =
  new URLSearchParams(window.location.search).get('hero') === 'b' ? 'b' : 'a';

export function App() {
  useRevealAll();
  return (
    <>
      <Nav />
      <main>
        {HERO === 'b' ? <HeroB /> : <HeroA />}
        <Reel />
        <Marquee />
        <Manifesto />
        <Chapters />
        <More />
        <Plans />
        <Close />
      </main>
      <Footer />
      <div className="grain" aria-hidden />
    </>
  );
}
