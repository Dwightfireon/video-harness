/* 查实际 DOM 显示内容，而不只核对完整的 SUBS/SRT 源数据。全程无声、无可见窗口。 */
import path from 'node:path';
import { openMeasurementPage } from './measurement-page.mjs';
import { observeSubtitleBatch } from './subtitle-observation.mjs';

export async function reviewSubtitles(project, { requireSubtitles = true, session = null } = {}) {
  const file = path.resolve(project, 'scene.html');
  if (session && session.file !== file) throw new Error('不能复用其他 HTML 的浏览器测量会话');
  const owned = !session;
  session ||= await openMeasurementPage(file);
  const { page } = session;
  const localErrors = [], checks = [];
  try {
    const subs = await page.evaluate(() => typeof SUBS !== 'undefined' ? SUBS : []);
    if (!subs.length && requireSubtitles) localErrors.push('没有可验证字幕');
    // A legacy silent visual project still has to execute its scene runtime.
    if (!subs.length) await page.evaluate(async () => { await window.renderAt(0); });
    const probes = [];
    for (const [i, sub] of subs.entries()) {
      const span = sub.e - sub.s;
      if (!(span > 0)) { localErrors.push('无效字幕区间：' + (i + 1)); continue; }
      for (const time of [sub.s + Math.min(.02, span / 4), (sub.s + sub.e) / 2, sub.e - Math.min(.02, span / 4)]) {
        probes.push({ cue: i + 1, time, text: sub.t });
      }
    }
    // One renderer round trip per bounded batch, not two per sample. Every
    // sample still awaits renderAt and measures the actual subtitle DOM.
    for (let start = 0; start < probes.length; start += 24) {
      const batch = await page.evaluate(observeSubtitleBatch, probes.slice(start, start + 24));
      checks.push(...batch);
    }
    const errors = [...session.errors, ...localErrors];
    const failures = checks.filter(c => !c.matches || !c.visible || c.overflow || c.outside);
    return { ok: !errors.length && !failures.length, cues: subs.length, probes: checks.length,
      maxLines: Math.max(0, ...checks.map(c => c.lines || 0)), errors, failures,
      note: '仅检查字幕实际显示、完整性、区间边缘与画布边界；不代替人工听检或逐字语音对齐' };
  } finally { if (owned) await session.close(); }
}
