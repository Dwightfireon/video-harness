/* vh-still-worker.mjs —— server.mjs 的静帧后台工作进程
 *   node vh-still-worker.mjs <project> <sceneCount>
 * 与 vh.mjs stills 相同：每场渲染中点一帧 JPEG 到 out/stills/s-XX.jpg
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser } from './lib/browser.mjs';

const [project, countArg] = process.argv.slice(2);
const count = parseInt(countArg, 10);
if (!project || !count) process.exit(1);

const { chromium } = await import('playwright').catch(() => ({ }));
if (!chromium) process.exit(3);
/* 与 CLI 共用本机 Chrome、沙箱及临时资料目录策略。 */
const stillArgs = ['--force-color-profile=srgb', '--use-gl=angle', '--use-angle=metal',
  '--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--disable-lcd-text'];
const browser = await launchBrowser(chromium, { headless: true, args: stillArgs });
try {
  const sceneUrl = pathToFileURL(path.join(project, 'scene.html')).href;
  const openPage = async (w = 1920, h = 1080) => {
    const p = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    await p.goto(sceneUrl);
    await p.evaluate(() => document.fonts.ready);
    await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    return p;
  };
  const firstPage = await openPage();
  const W = await firstPage.evaluate(() => window.W || 1920);
  const H = await firstPage.evaluate(() => window.H || 1080);
  if (W !== 1920 || H !== 1080) await firstPage.setViewportSize({ width: W, height: H });
  const outDir = path.join(project, 'out', 'stills');
  fs.mkdirSync(outDir, { recursive: true });
  const src = fs.readFileSync(path.join(project, 'scene.html'), 'utf8');
  const ranges = [...src.matchAll(/addScene\(\s*([\d.]+)\s*,\s*([\d.]+)/g)].map(m => [+m[1], +m[2]]);
  const total = Math.min(count, ranges.length);
  const workers = Math.max(1, Math.min(4, total));
  const extraPages = workers > 1
    ? await Promise.all(Array.from({ length: workers - 1 }, () => openPage(W, H)))
    : [];
  const pages = [firstPage, ...extraPages];
  let next = 0;
  await Promise.all(pages.map(async pg => {
    while (true) {
      const i = next++;
      if (i >= total) break;
      const [a, b] = ranges[i];
      const mid = Math.round(((a + b) / 2) * 10) / 10;
      await pg.evaluate(t => window.renderAt(t), mid);
      await pg.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      await pg.screenshot({
        path: path.join(outDir, `s-${String(i + 1).padStart(2, '0')}.jpg`),
        type: 'jpeg', quality: 88, animations: 'disabled',
      });
    }
  }));
} finally {
  await browser.close();
}
