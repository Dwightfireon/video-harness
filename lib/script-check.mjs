/* lib/script-check.mjs —— 合并式零成本文稿确定性体检（vh script-check）
 *
 * 解决的系统级根因：
 *   1. 原先 `clarity` + `humanize` + `script-pacing` 被拆成 3 条独立命令，逼着写稿 agent
 *      串行发起 3 轮工具调用（每轮重复烧掉数万 cache-read tokens）；
 *   2. 原始输出会把几十上百条低信噪比 pending 全倾倒进上下文，诱导模型陷入 30–70 次改稿死循环。
 *
 * 设计原则：
 *   - 零外部依赖、零 LLM 调用、毫秒级完成；
 *   - 复用既有 `clarity.mjs` / `humanize-check.mjs` / `script-pacing.mjs`，不复制规则、保持低耦合；
 *   - 输出严格按「P0 硬伤必改 / P1 结构与听感预警 / 简明统计与下一步」分层，同类限量折叠。
 */
import fs from 'node:fs';
import path from 'node:path';
import { analyze as analyzeClarity } from './clarity.mjs';
import { analyzeHumanize } from './humanize-check.mjs';
import { analyzeScriptPacing } from './script-pacing.mjs';
import { analyzeScriptCraft } from './script-craft.mjs';

function readIf(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function pendingPriority(msg) {
  const s = String(msg || '');
  if (s.startsWith('[结论链待核]')) return 0;
  if (s.startsWith('[因果缺中段]')) return 1;
  if (s.startsWith('[类比跨步待核]')) return 2;
  if (s.startsWith('[受众前提待核]')) return 3;
  if (s.startsWith('[抽象空转]')) return 4;
  if (s.startsWith('[口播解释待核]')) return 5;
  return 6;
}

/* 零 LLM 确定性文稿质量评分（0–100，仅作可读诊断与版本对照，不作硬阻断门槛） */
function computeQualityScore({ clarity, humanize, pacing, craft, p0, p1 }) {
  const clamp = v => Math.max(0, Math.min(100, Math.round(v)));
  const clarityFail = (clarity.fail || []).length;
  const clarityWarn = (clarity.warn || []).length;
  const clarityScore = clamp(100 - clarityFail * 22 - clarityWarn * 6);

  const hFindings = humanize.findings || [];
  const oralHard = hFindings.filter(f => f.severity === 'hard' && !['subtitle-wall', 'markdown-leak'].includes(f.kind)).length;
  const oralSoft = hFindings.filter(f => f.severity === 'soft' && !['subtitle-long', 'monotone-rhythm', 'punctuation-hygiene'].includes(f.kind)).length;
  const craftOral = (craft.p1 || []).filter(f => ['written-register', 'no-address', 'vague-quantifier'].includes(f.kind)).length;
  const oralityScore = clamp(100 - oralHard * 20 - oralSoft * 6 - craftOral * 10);

  const rhythmIssues = (pacing.findings || []).length
    + hFindings.filter(f => ['monotone-rhythm', 'fragment-split'].includes(f.kind)).length
    + (craft.p1 || []).filter(f => f.kind === 'rhythm-no-punch').length;
  const rhythmScore = clamp(100 - rhythmIssues * 10);

  const hookP0 = (craft.p0 || []).filter(f => f.kind === 'hook-restate').length;
  const hookP1 = (craft.p1 || []).filter(f => ['hook-restate', 'hook-no-tension', 'weak-ending'].includes(f.kind)).length;
  const hookScore = clamp(100 - hookP0 * 35 - hookP1 * 14);

  const hygieneHard = hFindings.filter(f => f.severity === 'hard' && ['subtitle-wall', 'markdown-leak', 'double-negation'].includes(f.kind)).length;
  const hygieneSoft = hFindings.filter(f => ['subtitle-long', 'punctuation-hygiene'].includes(f.kind)).length
    + (craft.p1 || []).filter(f => f.kind === 'term-inconsistency').length;
  const hygieneScore = clamp(100 - hygieneHard * 22 - hygieneSoft * 5);

  const total = clamp(
    clarityScore * 0.28 + oralityScore * 0.24 + rhythmScore * 0.16 + hookScore * 0.16 + hygieneScore * 0.16
  );
  return { total, clarity: clarityScore, orality: oralityScore, rhythm: rhythmScore, hook: hookScore, hygiene: hygieneScore,
    p0: p0.length, p1: p1.length };
}

export function runScriptCheck(project, options = {}) {
  const startedAt = Date.now();
  // 单次读盘并共享给全部四组确定性检查器，避免 4× 重复磁盘读取
  const scriptText = typeof options.scriptText === 'string' ? options.scriptText : readIf(path.join(project, '脚本.md'));
  const planText = typeof options.planText === 'string' ? options.planText : readIf(path.join(project, '方案.md'));
  let topic = options.topic || '';
  if (!topic) {
    try { topic = JSON.parse(readIf(path.join(project, 'PROJECT.json')) || '{}')?.name || ''; } catch {}
  }
  const shared = { ...options, scriptText, planText, topic };
  const clarity = analyzeClarity(project, shared);
  const humanize = analyzeHumanize(project, shared);
  const pacing = analyzeScriptPacing(project, shared);
  const craft = analyzeScriptCraft(project, shared);
  const p0 = [
    ...clarity.fail.map(msg => ({ source: 'clarity', kind: 'clarity-fail', msg })),
    ...(humanize.findings || []).filter(f => f.severity === 'hard').map(f => ({
      source: 'humanize', kind: f.kind, scene: f.scene, line: f.line, msg: f.msg,
    })),
    ...craft.p0.map(f => ({ source: 'craft', kind: f.kind, scene: f.scene, msg: f.msg })),
  ];

  const p1 = [
    ...craft.p1.map(f => ({ source: 'craft', kind: f.kind, scene: f.scene, msg: f.msg })),
    ...clarity.warn.map(msg => ({ source: 'clarity', kind: 'clarity-warn', msg })),
    ...(humanize.findings || []).filter(f => f.severity === 'soft').map(f => ({
      source: 'humanize', kind: f.kind, scene: f.scene, line: f.line, msg: f.msg,
    })),
    ...(pacing.findings || []).map(f => ({
      source: 'pacing', kind: f.kind, scene: f.scene, msg: f.msg,
    })),
  ];

  const rankedPending = [...(clarity.pending || [])].sort((a, b) => pendingPriority(a) - pendingPriority(b));
  const qualityScore = computeQualityScore({ clarity, humanize, pacing, craft, p0, p1 });

  const elapsedMs = Date.now() - startedAt;
  const ok = p0.length === 0;
  return {
    ok,
    elapsedMs,
    qualityScore,
    stats: {
      scenes: pacing.sceneCount || clarity.scenes?.length || 0,
      totalCjk: pacing.totalCjk || 0,
      estSec: pacing.totalSec || 0,
      avgSceneSec: pacing.avgSec || 0,
      p0Count: p0.length,
      p1Count: p1.length,
      pendingCount: rankedPending.length,
    },
    p0,
    p1,
    pendingSample: rankedPending.slice(0, 6),
    raw: { clarity, humanize, pacing, craft },
  };
}

export function formatScriptCheck(res, { maxP1 = 10, maxPending = 5 } = {}) {
  const { stats, p0, p1, pendingSample = [], qualityScore } = res;
  const scoreLine = qualityScore
    ? `质量画像（确定性参考，非通过门槛）：总分 ${qualityScore.total}/100（清晰 ${qualityScore.clarity} · 口语 ${qualityScore.orality} · 节奏 ${qualityScore.rhythm} · 钩子 ${qualityScore.hook} · 字幕卫生 ${qualityScore.hygiene}）`
    : null;
  const lines = [
    `文稿合并体检（零 LLM · ${res.elapsedMs}ms）：${stats.scenes} 场 · ${stats.totalCjk} 汉字 · 约 ${stats.estSec}s（场均 ${stats.avgSceneSec}s）`,
    `结果：P0 硬伤 ${stats.p0Count} 条 · P1 预警 ${stats.p1Count} 条 · 语义风险线索 ${stats.pendingCount} 条`,
    ...(scoreLine ? [scoreLine] : []),
    '',
  ];

  if (p0.length) {
    lines.push('【P0 · 必须一次性修完（确定性硬伤）】');
    for (const item of p0.slice(0, 15)) lines.push(`✗ [${item.source}] ${item.msg}`);
    if (p0.length > 15) lines.push(`… 另有 ${p0.length - 15} 条 P0（完整列表见 --json）`);
    lines.push('');
  } else {
    lines.push('✓ P0 确定性硬伤为 0（仅代表格式/依赖/受众必填项通过，不代表语义讲通或事实无误）', '');
  }

  if (p1.length) {
    const isStyleNit = item => ['subtitle-long', 'monotone-rhythm', 'long-scene'].includes(item.kind);
    const highP1 = p1.filter(item => !isStyleNit(item));
    const styleP1 = p1.filter(isStyleNit);
    const shown = [...highP1.slice(0, maxP1), ...styleP1.slice(0, Math.min(2, Math.max(0, maxP1 - highP1.length)))];
    const hiddenStyle = Math.max(0, styleP1.length - shown.filter(isStyleNit).length);
    const hiddenHigh = Math.max(0, highP1.length - shown.filter(x => !isStyleNit(x)).length);
    lines.push(`【P1 · 口播与结构预警（共 ${p1.length} 条，高优先认知/结构 ${highP1.length} 条 · 节奏字宽参考 ${styleP1.length} 条）】`);
    for (const item of shown) lines.push(`⚠ [${item.source}:${item.kind}] ${item.msg}`);
    if (shown.some(item => item.source === 'craft')) {
      lines.push('  （craft 表达质量项：每项处理一次即可，不为消除提示反复运行；因果完整和事实限定优先于句子长短。）');
    }
    if (hiddenHigh || hiddenStyle) {
      lines.push(`… 另有 ${hiddenHigh + hiddenStyle} 条软提示已折叠（节奏/字宽类为参考提示，严禁为消除软提示逐句切碎因果或反复刷检查）`);
    }
    lines.push('');
  }

  if (pendingSample.length && maxPending > 0) {
    const shown = pendingSample.slice(0, maxPending);
    lines.push(`【语义风险线索（非硬阻断，共 ${stats.pendingCount} 条，展示高优先前 ${shown.length} 条；请逐项自查是否真有断链）】`);
    for (const clue of shown) lines.push(`? ${clue}`);
    if (stats.pendingCount > shown.length) lines.push(`… 另有 ${stats.pendingCount - shown.length} 条待核线索（可用 --json 查看全部）`);
    lines.push('');
  }

  if (p0.length) {
    lines.push('下一步：汇总上述 P0（顺手处理高价值 P1 与真实断链线索）一次性批量修改，复查 1 遍确认 P0=0 即可推进；未清 P0 前不要调用 script-review。');
  } else if (p1.length || pendingSample.length) {
    lines.push('下一步：✓ P0 硬伤已清零——请勿为消除 P1 字宽/节奏软提示反复微调或重复运行 script-check；快速自查是否存在真实语义断链后立即推进下一步。');
  } else {
    lines.push('下一步：本地确定性体检全部通过，可直接推进下一步（不强制额外调用 LLM 审校）。');
  }
  return lines.join('\n');
}
