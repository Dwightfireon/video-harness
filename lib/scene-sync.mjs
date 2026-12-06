/* lib/scene-sync.mjs —— 静态声画同步护栏（纯本地确定性校验，零浏览器/模型开销）
 *
 * 定位：在 vh build 阶段（调用 gen.mjs 之前）提前拦住三类在长视频下高发的同步故障：
 *   1. 串场错位（Hard）：scenes.src.js 中声明了 `// @scene S{n}` 但与 脚本.md 对应场号不一致或重复。
 *      无 @scene 标签的既有项目保持兼容，不误报。
 *   2. 坐标系混用（Hard）：在场景代码里误调全局 `VH_FILM.cue(...)`（返回全片绝对秒数，
 *      而 render(t) 收到的是场内相对时间 t - s.start；长视频中后段会导致动画完全失效）。
 *      通过 maskJS 屏蔽注释与字符串，避免示例文案误报。
 *   3. 长场手填估算秒数（Warning）：单场旁白 >= 5 句、未使用 sceneCue/compileMotion/sceneTiming，
 *      却手写了 >= 2 处 >1.5s 的固定秒数触发点（--estimate 与 1.25x 实测相差 ~1.6x，极易脱节）。
 *      纯静态场或仅含 <=1.5s 开场入场的场景不误报。
 */
import fs from 'node:fs';
import path from 'node:path';
import { maskJS } from './js-mask.mjs';
import { parseScript } from './state.mjs';

const DYNAMIC_TIMING_RE = /\b(?:sceneCue|cueInScene|compileMotion|sceneTiming)\s*\(/;
const GLOBAL_CUE_RE = /\bVH_FILM\s*\.\s*cue\s*\(/;

function leadingSceneTag(chunk) {
  const lines = chunk.split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('//')) break;
    const match = /^\/\/\s*@scene\s+S(\d+)\b/i.exec(trimmed);
    if (match) return Number(match[1]);
  }
  return null;
}

function hardcodedLateTriggers(maskedCode) {
  const hits = [];
  const patterns = [
    /\benter\s*\([^,]+,\s*[^,]+,\s*(\d+(?:\.\d+)?|\.\d+)\s*[,)]/g,
    /\bP\s*\([^,]+,\s*(\d+(?:\.\d+)?|\.\d+)\s*,/g,
    /\b(?:from|at|in)\s*:\s*(\d+(?:\.\d+)?|\.\d+)\b/g,
  ];
  for (const re of patterns) {
    for (const m of maskedCode.matchAll(re)) {
      const value = Number(m[1]);
      if (Number.isFinite(value) && value > 1.5) hits.push(value);
    }
  }
  return hits;
}

export function analyzeSceneSync(scriptText, scenesSource) {
  const scriptScenes = parseScript(String(scriptText || ''));
  const chunks = String(scenesSource || '').split(/^\/\/---\s*$/m).map(s => s.trim()).filter(Boolean);
  const errors = [];
  const warnings = [];

  if (!scriptScenes.length || !chunks.length) {
    return { ok: true, errors, warnings, checkedScenes: 0 };
  }

  const seenTags = new Map();
  const count = Math.min(scriptScenes.length, chunks.length);

  for (let i = 0; i < count; i++) {
    const expected = scriptScenes[i].n;
    const chunk = chunks[i];
    const declared = leadingSceneTag(chunk);

    if (declared != null) {
      if (seenTags.has(declared)) {
        errors.push({
          kind: 'scene-tag-duplicate',
          scene: i + 1,
          declared,
          expected,
          message: `scenes.src.js 第 ${i + 1} 块重复声明 @scene S${declared}（首次出现在第 ${seenTags.get(declared)} 块）—— 请核对是否串场或复制错块`,
        });
      } else {
        seenTags.set(declared, i + 1);
      }
      if (declared !== expected) {
        errors.push({
          kind: 'scene-tag-mismatch',
          scene: i + 1,
          declared,
          expected,
          message: `scenes.src.js 第 ${i + 1} 块声明为 @scene S${declared}，但脚本第 ${i + 1} 场是 S${expected}（${scriptScenes[i].title || '未命名'}）—— 疑似改稿后串场错位`,
        });
      }
    }

    const masked = maskJS(chunk);
    if (GLOBAL_CUE_RE.test(masked)) {
      errors.push({
        kind: 'global-cue-in-scene',
        scene: expected,
        message: `S${expected} 在场内调用了全局 VH_FILM.cue(...)（返回全片绝对秒数，而 render(t) 收到的是场内相对时间）—— 长视频中后段会声画彻底脱节，请改为 VH_FILM.sceneCue(root, ...)`,
      });
    }

    const lineCount = scriptScenes[i].lines.length;
    if (lineCount >= 5 && !DYNAMIC_TIMING_RE.test(masked)) {
      const late = hardcodedLateTriggers(masked);
      if (late.length >= 2) {
        warnings.push({
          kind: 'hardcoded-long-scene-timing',
          scene: expected,
          lines: lineCount,
          triggers: late,
          message: `S${expected} 有 ${lineCount} 句旁白但未使用 VH_FILM.sceneCue / compileMotion，却手填了 ${late.length} 处 >1.5s 的固定秒数（${late.slice(0, 4).map(v => v + 's').join('、')}）—— 实测压缩时间轴后易与口播脱节`,
        });
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, checkedScenes: count };
}

export function checkProjectSceneSync(project) {
  const scriptPath = path.join(project, '脚本.md');
  const scenesPath = path.join(project, 'scenes.src.js');
  if (!fs.existsSync(scriptPath) || !fs.existsSync(scenesPath)) {
    return { ok: true, errors: [], warnings: [], checkedScenes: 0 };
  }
  return analyzeSceneSync(
    fs.readFileSync(scriptPath, 'utf8'),
    fs.readFileSync(scenesPath, 'utf8'),
  );
}
