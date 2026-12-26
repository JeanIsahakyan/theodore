/**
 * The home page: a dark, cinematic landing (src/home/). The nav and footer
 * are the site's, shared by every page (App.tsx).
 */
import { Reel } from '../home/Hero';
import { HeroA } from '../home/HeroA';
import { Close, More, Plans } from '../home/Rest';
import { Chapters, Manifesto, Marquee } from '../home/Story';

export function Home() {
  return (
    <>
      <HeroA />
      <Reel />
      <Marquee />
      <Manifesto />
      <Chapters />
      <More />
      <Plans />
      <Close />
    </>
  );
}
