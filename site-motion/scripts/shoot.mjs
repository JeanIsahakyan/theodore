// QA screenshots of the whole page at 390 and 1440, a QA report, and one
// overview sheet that reads on a phone. Needs Chrome (Playwright drives it).
// Usage: node scripts/shoot.mjs [url]   (writes to screenshots/)
import fs from 'node:fs';
import { chromium } from 'playwright';

const url = process.argv[2] ?? 'http://127.0.0.1:4180/';
const tag = process.argv[3] ? `${process.argv[3]}-` : ''; // e.g. `a`: file names get an a- prefix
const browser = await chromium.launch({ channel: 'chrome' });
fs.mkdirSync('screenshots', { recursive: true });
const dataUrl = (f) => `data:image/png;base64,${fs.readFileSync(f).toString('base64')}`;

const pages = {};
for (const [name, width, height] of [['390', 390, 844], ['1440', 1440, 900]]) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('requestfailed', (r) => errors.push('failed ' + r.url()));
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1800);
  await page.screenshot({ path: `screenshots/first-screen-${tag}${name}.png` });
  // A pinned stage cannot be photographed in one tall shot, so walk the page
  // (which fires every reveal) and stack the viewport frames.
  const total = await page.evaluate(() => document.documentElement.scrollHeight);
  const pin = await page.evaluate(() => {
    const el = document.querySelector('.pin');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top + scrollY, h: r.height };
  });
  // Scroll stops: every viewport, except inside the pinned runway, where it is
  // three stops, one per chapter (p = 0, 0.5, 1), so the pinned stage is not repeated.
  const ys = [];
  for (let y = 0; y < total - height; y += height) {
    if (pin && y > pin.top - height && y < pin.top + pin.h - 2 * height) continue;
    ys.push(y);
  }
  if (pin) for (const c of [0, 0.5, 1]) ys.push(pin.top + c * (pin.h - height));
  ys.sort((x, z) => x - z);
  ys.push(total - height);
  const frames = [];
  for (const y of ys) {
    await page.evaluate((v) => window.scrollTo(0, v), y);
    await page.waitForTimeout(1500);
    const at = await page.evaluate(() => window.scrollY);
    if (frames.length) await page.addStyleTag({ content: 'nav{visibility:hidden!important}' });
    frames.push({ at, buf: await page.screenshot() });
  }
  const qa = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    brokenImages: [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src),
    fonts: [...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family))],
    smallTargets: [...document.querySelectorAll('a,button')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.height < 32 && getComputedStyle(e).visibility !== 'hidden'; }).length,
  }));
  console.log(name, JSON.stringify({ ...qa, pageHeight: total, frames: frames.length, errors }));
  const stack = await browser.newPage({ viewport: { width, height: 400 } });
  const items = frames.map((f, i) => {
    const last = i === frames.length - 1;
    const visible = last ? Math.max(0, f.at - frames[i - 1].at) : height;
    return `<div style="height:${Math.round(visible)}px;overflow:hidden;position:relative"><img style="position:absolute;bottom:0;left:0;width:${width}px;height:${height}px" src="data:image/png;base64,${f.buf.toString('base64')}"></div>`;
  });
  await stack.setContent(`<body style="margin:0;background:#07080a">${items.join('')}</body>`);
  await stack.screenshot({ path: `screenshots/fullpage-${tag}${name}.png`, fullPage: true });
  pages[name] = { total: await stack.evaluate(() => document.documentElement.scrollHeight), width };
  await stack.close();
  await page.close();
}

// One sheet for a phone: the 1440 page in 3 columns, the 390 page in 4.
const cols = (name, n, w) => {
  const { total, width } = pages[name];
  const scale = w / width;
  const colH = Math.ceil((total * scale) / n);
  return Array.from({ length: n }, (_, i) =>
    `<div style="width:${w}px;height:${colH}px;overflow:hidden;position:relative;border-radius:6px;box-shadow:0 0 0 1px #ffffff22"><img style="position:absolute;left:0;top:${-i * colH}px;width:${w}px" src="${dataUrl(`screenshots/fullpage-${tag}${name}.png`)}"></div>`).join('');
};
const sheet = await browser.newPage({ viewport: { width: 1600, height: 800 } });
await sheet.setContent(`<body style="margin:0;padding:32px;width:1536px;background:#07080a;color:#f2f3f5;font:600 28px system-ui">
  <div style="margin-bottom:14px">Desktop · 1440 px</div>
  <div style="display:flex;gap:12px;margin-bottom:48px">${cols('1440', 3, 504)}</div>
  <div style="margin-bottom:14px">Phone · 390 px</div>
  <div style="display:flex;gap:12px">${cols('390', 4, 372)}</div></body>`);
await sheet.screenshot({ path: `screenshots/overview${tag ? '-' + tag.slice(0, -1) : ''}.png`, fullPage: true });
await browser.close();
