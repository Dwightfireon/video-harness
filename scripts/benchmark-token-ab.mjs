#!/usr/bin/env node
/* Token 效率非退化 A/B 验收脚本（支持纯离线代理测量与真实联网多轮交错对照）
 *
 * 用法：
 *   1. 离线代理对照（默认，零网络调用，不改项目数据）：
 *      node scripts/benchmark-token-ab.mjs --offline [--project projects/<目录> | dist/<包>]
 *
 *   2. 真实联网 A/B 对照（默认走真实生产 opencode 配置、A-B-A-B 交错、仅测所选范围）：
 *      node scripts/benchmark-token-ab.mjs --live --cases all|discovery|review --repeats 2 \
 *        [--runner opencode|http] [--project projects/<目录>]
 *
 * 设计纪律：
 *   - discovery 严格使用 lib/discovery.mjs 真实调用签名（不虚构未传递的 exclude 参数）；
 *   - script-review 优先读取真实项目或 dist/ 交付脚本，并用 quoteMatchRate + 本地体检对齐度评估质量；
 *   - 离线模式严格报告字符数与 UTF-8 字节数代理指标，绝不冒充真实 Token；
 *   - 真实模式区分网关/OpenCode 实报 costUsd 与模型匹配时的参考单价估算，不张冠李戴。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { discoveryPrompt, splitQueryDirections } from '../lib/discovery-prompts.mjs';
import { parseCandidates, filterCandidates } from '../lib/discovery.mjs';
import { normalizeQuestion } from '../lib/topic-contract.mjs';
import { topicHistory, feedbackContext } from '../lib/topic-memory.mjs';
import { currentAgentMessages, agentWorkflowPrompt, buildCandidates, pickProvider } from '../lib/agent.mjs';
import { createProviderPool } from '../lib/provider-pool.mjs';
import { buildReviewPrompt, parseReviewOutput, resolveReviewModel } from '../lib/script-review.mjs';
import { analyze as analyzeClarity } from '../lib/clarity.mjs';
import { analyzeScriptPacing } from '../lib/script-pacing.mjs';
import { analyzeHumanize } from '../lib/humanize-check.mjs';
import { costOf, PRICE } from '../lib/cost.mjs';
import { currentSelection, parseConfigJSON, readSettings } from '../lib/provider-settings.mjs';
import { prepareExecution } from '../lib/execution-config.mjs';
import { extractOpencodeUsage } from '../lib/usage-telemetry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

function arg(name, fallback = '') {
  const idx = process.argv.indexOf('--' + name);
  return idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--') ? process.argv[idx + 1] : fallback;
}
const has = name => process.argv.includes('--' + name);

async function loadHeadModule(relPath, importRewrites = []) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-ab-head-'));
  let src = execFileSync('git', ['show', 'HEAD:' + relPath], { cwd: REPO, encoding: 'utf8' });
  for (const [from, to] of importRewrites) src = src.replaceAll(from, to);
  const file = path.join(tmpDir, path.basename(relPath));
  fs.writeFileSync(file, src, 'utf8');
  const mod = await import(file);
  return { mod, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

/* 严格对齐 lib/discovery.mjs:455 的真实生产调用签名（不人为注入未传递的 exclude）。 */
function loadRealDiscoveryInputs() {
  const schedPath = path.join(REPO, 'schedule.json');
  const sched = JSON.parse(fs.readFileSync(schedPath, 'utf8'));
  const history = topicHistory(sched).sort((a, b) => a.at - b.at);
  const preferences = feedbackContext(sched);
  const cfg = sched.discoveryConfig || {};
  const query = cfg.query || 'AI、科技、科普';
  const mode = ['focused', 'explore', 'recent'].includes(cfg.mode) ? cfg.mode : 'focused';
  const count = Math.max(1, Math.min(10, Number(cfg.count) || 3));
  return { sched, history, preferences, query, mode, count };
}

/* 优先选取用户指定项目，其次选取 dist/ 中最新真实交付脚本；均无时使用含已知缺陷的对照脚本（绝不用零缺陷假脚本）。 */
function loadReviewInputs(explicitDir) {
  const pickDir = () => {
    if (explicitDir && fs.existsSync(path.join(path.resolve(explicitDir), '脚本.md'))) return path.resolve(explicitDir);
    const distDir = path.join(REPO, 'dist');
    try {
      const candidates = fs.readdirSync(distDir)
        .filter(d => !d.startsWith('.') && fs.existsSync(path.join(distDir, d, '脚本.md')))
        .map(d => ({ dir: path.join(distDir, d), mtime: fs.statSync(path.join(distDir, d, '脚本.md')).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (candidates.length) return candidates[0].dir;
    } catch {}
    return '';
  };

  const targetDir = pickDir();
  if (targetDir) {
    const script = fs.readFileSync(path.join(targetDir, '脚本.md'), 'utf8');
    const plan = fs.existsSync(path.join(targetDir, '方案.md')) ? fs.readFileSync(path.join(targetDir, '方案.md'), 'utf8') : '';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-ab-rev-'));
    try {
      fs.writeFileSync(path.join(tmp, 'PROJECT.json'), '{}');
      fs.writeFileSync(path.join(tmp, '脚本.md'), script);
      if (plan) fs.writeFileSync(path.join(tmp, '方案.md'), plan);
      const clarity = analyzeClarity(tmp);
      const pacing = analyzeScriptPacing(tmp);
      const humanize = analyzeHumanize(tmp);
      return { sourceLabel: path.relative(REPO, targetDir) || targetDir, script, plan, clarity, pacing, humanize };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 兜底：含明确可检出缺陷（匿名哑谜、容器词、AI 官腔、否定排比）的对照样本
  const script = [
    '# 缺陷对照样例',
    '',
    '## S1 · 开场',
    '1. 值得注意的是，说这话的人今年说代码已被解决，底层逻辑正在发生范式转移。',
    '2. 这不是简单的升级，而是一场全面重塑，大项目他依然接不住。',
    '← 依赖：无',
    '',
    '## S2 · 另一拨研究',
    '1. 另一拨研究做了个实验，结果发现效率没提上去，反而卡点挪了位置。',
    '2. 写到这儿，先别当结论，总之看情况吧。',
    '← 依赖：S1',
    '',
    '## 术语',
    '- 范式转移：底层工作方式发生根本变化。',
  ].join('\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-ab-rev-'));
  try {
    fs.writeFileSync(path.join(tmp, 'PROJECT.json'), '{}');
    fs.writeFileSync(path.join(tmp, '脚本.md'), script);
    fs.writeFileSync(path.join(tmp, '方案.md'), '受众基线：已经知道基础编程，不知道评估细节。');
    return {
      sourceLabel: 'defect-seeded-fallback',
      script,
      plan: '受众基线：已经知道基础编程，不知道评估细节。',
      clarity: analyzeClarity(tmp),
      pacing: analyzeScriptPacing(tmp),
      humanize: analyzeHumanize(tmp),
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function evaluateDiscoveryOutput(text, { sched, query }) {
  const parsed = parseCandidates(text);
  if (!Array.isArray(parsed)) {
    return { valid: false, parsedCount: 0, schemaPass: 0, novelAfterDedup: 0, dirCoverage: 0 };
  }
  const schemaPass = parsed.filter(c =>
    normalizeQuestion(c?.question) &&
    [c?.subject, c?.coreQuestion, c?.why].every(v => typeof v === 'string' && v.trim()),
  ).length;
  const novel = filterCandidates(parsed, sched);
  const dirs = splitQueryDirections(query);
  let dirCoverage = 0;
  if (dirs.length >= 2) {
    const blob = parsed.map(c => `${c.topic || ''} ${c.subject || ''} ${c.coreQuestion || ''}`).join(' ').toLowerCase();
    for (const d of dirs) {
      const tokens = d.toLowerCase().split(/[与和及\s/]+/).filter(t => t.length >= 2);
      if (tokens.some(t => blob.includes(t))) dirCoverage++;
    }
  }
  return { valid: true, parsedCount: parsed.length, schemaPass, novelAfterDedup: novel.length, dirCoverage };
}

function evaluateReviewOutput(text, script) {
  try {
    const parsed = parseReviewOutput(text);
    const norm = s => String(s || '').replace(/\s+/g, '');
    const scriptNorm = norm(script);
    const quoted = parsed.issues.filter(i => i.quote && i.quote.length >= 4);
    const matchedQuotes = quoted.filter(i => scriptNorm.includes(norm(i.quote))).length;
    const quoteMatchRate = quoted.length ? +(matchedQuotes / quoted.length * 100).toFixed(1) : 100;
    return {
      valid: true,
      verdict: parsed.verdict,
      issues: parsed.issues.length,
      highIssues: parsed.issues.filter(i => i.severity === 'high').length,
      categories: [...new Set(parsed.issues.map(i => i.category))].sort().join(','),
      quoteMatchRate,
    };
  } catch {
    return { valid: false, verdict: 'parse-error', issues: 0, highIssues: 0, categories: '', quoteMatchRate: 0 };
  }
}

async function runViaOpencode({ system, prompt, model, cwd = REPO, timeoutMs = 180000 }) {
  const prepared = prepareExecution(cwd, { env: process.env, home: process.env.HOME, config: { name: 'opencode', model }, requireCredentials: false });
  const childEnv = { ...prepared.childEnv };
  let doc = {};
  try { doc = childEnv.OPENCODE_CONFIG_CONTENT ? parseConfigJSON(childEnv.OPENCODE_CONFIG_CONTENT) : {}; } catch {}
  const agentName = 'vh-ab-bench-' + randomUUID();
  doc = {
    ...doc,
    agents: {
      ...doc.agents,
      [agentName]: {
        mode: 'primary',
        description: '一次性无工具 A/B 验收代理',
        system,
        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
        steps: 2,
      },
    },
  };
  childEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(doc);
  const argv = ['run', '--format', 'json', '--auto', '--agent', agentName, '--standalone', '-m', model, prompt];
  const bin = process.env.VH_OPENCODE_BIN || 'opencode';
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch {}
      reject(new Error(`opencode 超时 (>${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      const events = [], texts = [];
      let errMsg = '';
      for (const line of stdout.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const ev = JSON.parse(s);
          events.push(ev);
          if (ev.type === 'text' && typeof ev.part?.text === 'string' && ev.part.text.trim()) texts.push(ev.part.text.trim());
          if (ev.type === 'error' && ev.error?.message) errMsg = ev.error.message;
        } catch {}
      }
      if (code !== 0 || (!texts.length && errMsg)) {
        reject(new Error(prepared.redactText(errMsg || stderr.trim() || `opencode 退出 ${code}`).slice(0, 300)));
        return;
      }
      resolve({ text: texts.at(-1) || stdout.trim(), usage: extractOpencodeUsage(events) });
    });
  });
}

async function runOffline() {
  const { history, preferences, query, mode, count } = loadRealDiscoveryInputs();
  const headDp = await loadHeadModule('lib/discovery-prompts.mjs', [
    ["from './topic-dedup.mjs'", `from '${path.join(REPO, 'lib/topic-dedup.mjs')}'`],
  ]);
  const date = '2026-12-02';
  // 与 lib/discovery.mjs:455 保持 100% 相同的参数签名（不传入生产中不传的 exclude）
  const dpArgs = { query, count, mode, history, preferences, date };
  const dpHead = headDp.mod.discoveryPrompt(dpArgs);
  const dpCurr = discoveryPrompt(dpArgs);
  headDp.cleanup();

  const policy = agentWorkflowPrompt(REPO);
  const oldSys = [{ role: 'system', content: 'HEADER\n' + policy + '\n【最近几轮】\n1. 用户：测试\n' }, { role: 'user', content: 'hi' }];
  const headAgentPolicyDupBytes = Buffer.byteLength(oldSys[0].content + '\n\n' + policy);
  const currAgentSysBytes = Buffer.byteLength(currentAgentMessages(REPO, oldSys)[0].content);

  const rev = loadReviewInputs(arg('project', ''));
  const revDefault = buildReviewPrompt({ ...rev, date, compactScript: false });
  const revCompact = buildReviewPrompt({ ...rev, date, compactScript: true });

  console.log('=== 离线代理指标对照（严格声明：仅报告字符数/UTF-8字节数代理指标，非真实 Token 数） ===');
  console.log(`discovery 签名对齐：mode=${mode}, count=${count}, history=${history.length} 条（与 lib/discovery.mjs 一致，无人工 exclude）`);
  console.log(`script-review 样本：${rev.sourceLabel}（本地基线：clarityFail=${rev.clarity.fail.length}, clarityWarn=${rev.clarity.warn.length}, humanizeHard=${rev.humanize.hardCount}, humanizeSoft=${rev.humanize.softCount}）\n`);
  console.table([
    {
      item: '1. discoveryPrompt (真实生产签名，无人工 exclude)',
      status: '已保留（无损等价）',
      beforeChars: dpHead.length,
      afterChars: dpCurr.length,
      deltaChars: ((dpCurr.length - dpHead.length) / dpHead.length * 100).toFixed(2) + '%',
      beforeBytes: Buffer.byteLength(dpHead),
      afterBytes: Buffer.byteLength(dpCurr),
      deltaBytes: ((Buffer.byteLength(dpCurr) - Buffer.byteLength(dpHead)) / Buffer.byteLength(dpHead) * 100).toFixed(2) + '%',
    },
    {
      item: '2. agent system policy 去重 (含 memory/worklog)',
      status: '已保留（Bug 修复）',
      beforeChars: (oldSys[0].content + '\n\n' + policy).length,
      afterChars: currentAgentMessages(REPO, oldSys)[0].content.length,
      deltaChars: ((currentAgentMessages(REPO, oldSys)[0].content.length - (oldSys[0].content + '\n\n' + policy).length) / (oldSys[0].content + '\n\n' + policy).length * 100).toFixed(2) + '%',
      beforeBytes: headAgentPolicyDupBytes,
      afterBytes: currAgentSysBytes,
      deltaBytes: ((currAgentSysBytes - headAgentPolicyDupBytes) / headAgentPolicyDupBytes * 100).toFixed(2) + '%',
    },
    {
      item: `3. script-review (${rev.sourceLabel.slice(0, 28)}) 默认 vs compactScript`,
      status: '默认关闭（待实网验收）',
      beforeChars: revDefault.length,
      afterChars: revCompact.length,
      deltaChars: ((revCompact.length - revDefault.length) / revDefault.length * 100).toFixed(2) + '%',
      beforeBytes: Buffer.byteLength(revDefault),
      afterBytes: Buffer.byteLength(revCompact),
      deltaBytes: ((Buffer.byteLength(revCompact) - Buffer.byteLength(revDefault)) / Buffer.byteLength(revDefault) * 100).toFixed(2) + '%',
    },
  ]);
}

async function runLive(repeats) {
  const runnerKind = arg('runner', 'opencode');
  const casesArg = arg('cases', 'all');
  if (!['opencode', 'http'].includes(runnerKind)) throw new Error('--runner 只能是 opencode 或 http');
  if (!['all', 'discovery', 'review'].includes(casesArg)) throw new Error('--cases 只能是 all、discovery 或 review');

  const { sched, history, preferences, query, mode, count } = loadRealDiscoveryInputs();
  const rev = loadReviewInputs(arg('project', ''));
  const date = new Date().toISOString().slice(0, 10);
  const headDp = await loadHeadModule('lib/discovery-prompts.mjs', [
    ["from './topic-dedup.mjs'", `from '${path.join(REPO, 'lib/topic-dedup.mjs')}'`],
  ]);

  // 模型选择严格对齐真实生产配置
  const sel = currentSelection();
  const discoveryModel = `${sel.provider}/${sel.model}`;
  const reviewModel = resolveReviewModel().model;

  let httpCandidates = null, httpPreferred = null;
  if (runnerKind === 'http') {
    httpCandidates = buildCandidates();
    httpPreferred = await pickProvider(REPO, httpCandidates, undefined, readSettings());
    if (!httpPreferred) throw new Error('未找到可用 HTTP 模型渠道凭证');
  }

  const dpArgs = { query, count, mode: mode === 'recent' ? 'focused' : mode, history, preferences, date };
  const pairs = [];
  if (casesArg === 'all' || casesArg === 'discovery') {
    pairs.push({
      group: 'discovery',
      model: runnerKind === 'opencode' ? discoveryModel : `${httpPreferred.name}/${httpPreferred.model}`,
      a: { label: 'discovery:HEAD', system: '只根据用户资料提出具体、值得调查的问题，直接输出所要求的 JSON；不使用任何工具。', prompt: headDp.mod.discoveryPrompt(dpArgs) },
      b: { label: 'discovery:CURR', system: '只根据用户资料提出具体、值得调查的问题，直接输出所要求的 JSON；不使用任何工具。', prompt: discoveryPrompt(dpArgs) },
      evaluate: text => evaluateDiscoveryOutput(text, { sched, query }),
    });
  }
  if (casesArg === 'all' || casesArg === 'review') {
    pairs.push({
      group: 'review',
      model: runnerKind === 'opencode' ? reviewModel : `${httpPreferred.name}/${httpPreferred.model}`,
      a: { label: 'review:default', system: '你是独立视频文稿审校员，只输出符合要求的 JSON，不调用任何工具。', prompt: buildReviewPrompt({ ...rev, date, compactScript: false }) },
      b: { label: 'review:compact', system: '你是独立视频文稿审校员，只输出符合要求的 JSON，不调用任何工具。', prompt: buildReviewPrompt({ ...rev, date, compactScript: true }) },
      evaluate: text => evaluateReviewOutput(text, rev.script),
    });
  }

  const plannedCalls = pairs.length * 2 * repeats;
  console.log(`=== 真实联网 A/B 交错对照（runner=${runnerKind}，cases=${casesArg}，repeats=${repeats}，预计总调用 ${plannedCalls} 次） ===`);
  console.log(`review 样本：${rev.sourceLabel}（本地基线：clarityFail=${rev.clarity.fail.length}, humanizeHard=${rev.humanize.hardCount}, humanizeSoft=${rev.humanize.softCount}）`);

  async function invokeOne(system, prompt, model) {
    if (runnerKind === 'opencode') return runViaOpencode({ system, prompt, model });
    const pool = createProviderPool({ candidates: httpCandidates, preferred: httpPreferred.name, log: () => {} });
    const resp = await pool.chat([{ role: 'system', content: system }, { role: 'user', content: prompt }], [], undefined, '', { maxOutputTokens: 4000 });
    return { text: resp?.choices?.[0]?.message?.content || '', usage: { ...pool.usage, model: httpPreferred.model } };
  }

  const rows = [];
  try {
    for (const pair of pairs) {
      // A-B-A-B 交错顺序执行，抵消服务端预热/时段波动偏置
      for (let i = 1; i <= repeats; i++) {
        const order = i % 2 === 1 ? [pair.a, pair.b] : [pair.b, pair.a];
        for (const variant of order) {
          const t0 = performance.now();
          let ok = false, failures = 0, usage = null, quality = {};
          try {
            const res = await invokeOne(variant.system, variant.prompt, pair.model);
            usage = res.usage;
            quality = pair.evaluate(res.text);
            ok = Boolean(quality.valid);
          } catch (e) {
            failures += 1;
            quality = { valid: false, error: e.message.slice(0, 120) };
          }
          const elapsedMs = Math.round(performance.now() - t0);
          const cost = usage ? costOf({ ...usage, model: pair.model }, PRICE) : null;
          rows.push({
            case: variant.label,
            run: i,
            model: pair.model,
            ok,
            failures,
            elapsedMs,
            promptTok: usage?.prompt ?? null,
            cachedTok: usage?.cached ?? null,
            uncachedTok: usage?.uncached ?? null,
            completionTok: usage?.completion ?? null,
            reasoningTok: usage?.reasoning ?? null,
            reportedUsd: cost?.basis === 'reported' ? +cost.usd.toFixed(6) : null,
            refEstUsd: cost?.basis === 'reference-deepseek-v4.1-flash' ? +cost.usd.toFixed(6) : null,
            ...quality,
          });
        }
      }
    }
    console.table(rows);
    const outPath = path.join(os.tmpdir(), `vh-token-ab-live-${Date.now()}.json`);
    fs.writeFileSync(outPath, JSON.stringify({ runnerKind, casesArg, repeats, reviewSample: rev.sourceLabel, rows }, null, 2));
    console.log('原始实测结果已保存：' + outPath);
  } finally {
    headDp.cleanup();
  }
}

if (has('live')) {
  const repeats = Math.max(1, Math.min(10, Number(arg('repeats', '2')) || 2));
  await runLive(repeats);
} else {
  await runOffline();
}
