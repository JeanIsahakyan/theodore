import { useRevealAll } from './hooks';
import { Hero, Nav, Reel } from './sections/Hero';
import { Close, Footer, More, Plans } from './sections/Rest';
import { Chapters, Manifesto, Marquee } from './sections/Story';

export function App() {
  useRevealAll();
  return (
    <>
      <Nav />
      <main>
        <Hero />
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
