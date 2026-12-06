import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareRequestContext } from '../lib/request-context.mjs';
import { discoveryPrompt } from '../lib/discovery-prompts.mjs';
import { currentAgentMessages, agentWorkflowPrompt, runAgent } from '../lib/agent.mjs';
import { buildReviewPrompt, extractScriptMetadata, runScriptReview } from '../lib/script-review.mjs';
import { writeSettings } from '../lib/provider-settings.mjs';
import {
  telemetryEnabled,
  extractOpencodeUsage,
  extractOpenAIUsage,
  normalizePoolUsage,
  mergeUsage,
  appendUsageLedger,
  readUsageLedger,
} from '../lib/usage-telemetry.mjs';
import { collectDiscoveryResearch } from '../lib/discovery-evidence.mjs';
import { createProviderPool, ProviderRequestError } from '../lib/provider-pool.mjs';
import { analyze as analyzeCost, report as reportCost, costOf, analyzeSummary, reportSummary } from '../lib/cost.mjs';
import { recommendPartition } from '../lib/publish-partition-pick.mjs';

test('discoveryPrompt: 完整保留 40 条近期记录（含 id/status/零截断）与非近期反馈 coreQuestion，仅消除真正重复与空字段', () => {
  const longCore = '这是一个长达两百五十字符的核心研究问题用于验证零截断语义等价性：'.repeat(8);
  const longSubject = '一个长达八十字符的复杂机制与工程研究对象名称用于验证零截断'.repeat(2);
  const longNote = '这是一条四百字的用户显式反馈笔记绝不能被截断。'.repeat(18);
  const history = Array.from({ length: 560 }, (_, i) => ({
    id: `h-${i + 1}`,
    topic: `选题-${i + 1}`,
    subject: i === 520 ? longSubject : `对象-${i + 1}`,
    coreQuestion: i === 520 ? longCore : `核心问题-${i + 1}`,
    status: i === 555 ? 'duplicate' : 'queued',
  }));

  const prompt = discoveryPrompt({
    query: '机制研究',
    // 选题-560 在 recent40，选题-100 在 emittedOlder，选题-1 在第 541+ 条未被输出到 olderTitles
    exclude: ['选题-560', '选题-100', '选题-1', '仅在排除列表里的标题'],
    history,
    preferences: {
      notes: '讲清因果',
      examples: [
        // 在 recent40 中且 coreQuestion 完全相同：可省略重复 coreQuestion，去除空 reason/note，保留 at
        { topic: '选题-522', coreQuestion: '核心问题-522', kind: 'interested', reason: '', note: '', at: 1764000000000 },
        // 同 topic 在 recent40 中但 coreQuestion 不同：绝不省略！
        { topic: '选题-521', coreQuestion: '与历史略有不同的核心问题', kind: 'interested', reason: '', note: '', at: 1764000000500 },
        // 不在 recent40 中（在较早历史里）：必须完整保留 coreQuestion、note 与 at，零截断！
        { topic: '选题-100', coreQuestion: '较早反馈的完整核心问题内容不能丢失', kind: 'not-interested', reason: '太宽泛', note: longNote, at: 1763000000000 },
      ],
    },
  });

  // 1. 恢复全部 40 条近期记录（h-521 ~ h-560，含第 21–40 条的 id 与 duplicate 切片语义）
  assert.match(prompt, /"id":"h-521"/, '第 40 条近期记录必须保留 id 以支持 updateOf');
  assert.match(prompt, /"id":"h-556".*"status":"duplicate"/, 'recent 40 切片语义保持不变');
  assert.ok(prompt.includes(longSubject), 'subject 零截断');
  assert.ok(prompt.includes(longCore), 'coreQuestion 零截断');

  // 2. exclude 仅去掉真正输出到 prompt 中的重复标题；超出 500 条未输出的 选题-1 必须保留！
  const excludeLine = prompt.split('\n').find(l => l.startsWith('已有标题：')) || '';
  assert.doesNotMatch(excludeLine, /"选题-560"/);
  assert.doesNotMatch(excludeLine, /"选题-100"/);
  assert.match(excludeLine, /"选题-1"/, '超出 500 条历史窗口未被输出的标题不应从 exclude 误删');
  assert.match(excludeLine, /"仅在排除列表里的标题"/);

  // 3. preferences 无损净化：空字符串字段被剔除，时间戳保留，较早反馈的完整 coreQuestion 与长 note 零丢失
  const prefsLine = prompt.split('\n').find(l => l.startsWith('用户明确偏好与反馈（资料）：')) || '';
  assert.doesNotMatch(prefsLine, /"reason":""/);
  assert.doesNotMatch(prefsLine, /"note":""/);
  assert.match(prefsLine, /1764000000000/);
  assert.match(prefsLine, /1763000000000/);
  assert.ok(prefsLine.includes('较早反馈的完整核心问题内容不能丢失'), '非近期反馈的 coreQuestion 不得丢失');
  assert.ok(prefsLine.includes(longNote), '用户显式长反馈笔记不得截断');
  const parsedPrefs = JSON.parse(prefsLine.replace('用户明确偏好与反馈（资料）：', ''));
  assert.equal(parsedPrefs.examples[0].coreQuestion, undefined, '与 recent40 逐字相同的 coreQuestion 去重');
  assert.equal(parsedPrefs.examples[1].coreQuestion, '与历史略有不同的核心问题', '同 topic 但 coreQuestion 不同不得省略');
  assert.equal(parsedPrefs.examples[2].coreQuestion, '较早反馈的完整核心问题内容不能丢失', '不在 recent40 的反馈 coreQuestion 完整保留');
});

test('agent: currentAgentMessages 消除多份重复 policy，且保留每轮 tail 的完整规则与时长提醒', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-token-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'PROJECT.json'), '{}');

  const policy = agentWorkflowPrompt(dir);
  // 模拟旧检查点已累积 2 份相同 policy
  const oldSys = [
    { role: 'system', content: 'HEAD\n' + policy + '\n【最近几轮】\n1. 测试\n\n' + policy },
    { role: 'user', content: 'hi' },
  ];
  const projected = currentAgentMessages(dir, oldSys);
  assert.equal(projected[0].content.split(policy).length - 1, 1);
  assert.ok(projected[0].content.endsWith(policy));

  let captured = null;
  const res = await runAgent(dir, '先讨论，不要写入。', {
    providers: [{ name: 'opendesign', key: 'fixture', base: 'http://fixture.invalid' }],
    mode: 'topic',
    instruction: '先讨论，不要写入。',
    stepBudget: 2,
    request: async (_prov, msgs) => {
      captured = msgs;
      return { choices: [{ message: { role: 'assistant', content: '好的，先讨论。' } }] };
    },
  });
  assert.equal(res.status, 'completed');
  // system 中只出现 1 次 policy 且位于末尾
  assert.equal(captured[0].content.split(policy).length - 1, 1);
  assert.ok(captured[0].content.endsWith(policy));
  // 回滚验证：每轮 tail 仍保留完整 agentWorkflowPrompt（含当前政策优先提醒）以防长任务行为退化
  const tail = captured.at(-1).content;
  assert.match(tail, /当前政策优先于历史制作提示/);
});

test('script-review: 默认保留完整脚本与重审契约；可选 compactScript 保持同源位置锚点；显式 reuseCache 具有完备失效校验', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-token-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-token-review-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeSettings({ preferredProvider: 'opencode-go', models: { 'opencode-go': 'hy4-flash-free' } }, home);

  const script = [
    '# 测试脚本',
    '## S1 · 开场',
    '1. 第一句旁白。',
    '2、 第二句顿号旁白。',
    '（画面提示：此处切到对比曲线）',
    '  3) 第三句缩进括号旁白。',
    '← 依赖：无',
    '',
    '## 术语',
    '- 唯一术语：用于验证附录完整保留。',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'PROJECT.json'), '{}');
  fs.writeFileSync(path.join(dir, '方案.md'), '受众基线：已经知道基础概念，不知道唯一术语。');
  fs.writeFileSync(path.join(dir, '脚本.md'), script);

  // 1. 默认 buildReviewPrompt 保留完整 脚本.md（不擅自改变呈现方式）
  const defaultPrompt = buildReviewPrompt({ script, clarity: { fail: [], warn: [], pending: [] }, pacing: { findings: [] } });
  assert.match(defaultPrompt, /【待审脚本完整文件（脚本\.md）】/);
  assert.equal(defaultPrompt.split('第一句旁白。').length - 1, 2);

  // 2. 可选 compactScript 严格匹配 parseNarrationScenes 语法并保留夹杂注释的位置锚点
  const meta = extractScriptMetadata(script);
  assert.match(meta, /\[S1 编号旁白 1–2 见上方盲听流\]\n（画面提示：此处切到对比曲线）\n\[S1 编号旁白 3 见上方盲听流\]/);
  assert.match(meta, /← 依赖：无/);
  assert.match(meta, /唯一术语/);
  const compactPrompt = buildReviewPrompt({ script, clarity: { fail: [], warn: [], pending: [] }, pacing: { findings: [] }, compactScript: true });
  assert.equal(compactPrompt.split('第一句旁白。').length - 1, 1);
  assert.equal(compactPrompt.split('第二句顿号旁白。').length - 1, 1);
  assert.equal(compactPrompt.split('第三句缩进括号旁白。').length - 1, 1);

  // 3. runScriptReview 默认不静默复用缓存（保留显式重审语义）
  let calls = 0;
  const runner = async () => {
    calls++;
    return JSON.stringify({ verdict: 'pass', summary: '清晰', strengths: ['直白'], issues: [] });
  };
  const r1 = await runScriptReview(dir, { home, env: {}, date: '2026-12-02', runner });
  assert.equal(calls, 1);
  assert.notEqual(r1.cached, true);
  const r2 = await runScriptReview(dir, { home, env: {}, date: '2026-12-02', runner });
  assert.equal(calls, 2, '默认调用必须实际重跑，不得静默返回旧随机样本');

  // 4. 显式 reuseCache: true 命中完备 inputHash 缓存，并同步修复被删除的 审查-文稿.md
  fs.unlinkSync(path.join(dir, '审查-文稿.md'));
  const r3 = await runScriptReview(dir, { home, env: {}, date: '2026-12-02', reuseCache: true, runner });
  assert.equal(calls, 2);
  assert.equal(r3.cached, true);
  assert.equal(fs.existsSync(path.join(dir, '审查-文稿.md')), true);

  // 5. 任一依赖变化均立即失效：跨天 date 变化 / 换模型 / 修改方案 / 篡改缓存 JSON / force: true
  await runScriptReview(dir, { home, env: {}, date: '2026-12-03', reuseCache: true, runner });
  assert.equal(calls, 3, '跨天日期变化影响时效性审校，缓存必须失效');

  await runScriptReview(dir, { home, env: {}, date: '2026-12-03', reuseCache: true, force: true, runner });
  assert.equal(calls, 4, 'force: true 必须穿透缓存');

  // 篡改缓存为不合法结构（含 high issue 却标 pass）：必须拒绝复用并重跑
  const jsonPath = path.join(dir, 'out/.vh-script-review.json');
  const bad = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  bad.review = { verdict: 'pass', summary: '伪造', strengths: [], issues: [{ severity: 'high', problem: '硬伤' }] };
  fs.writeFileSync(jsonPath, JSON.stringify(bad));
  await runScriptReview(dir, { home, env: {}, date: '2026-12-03', reuseCache: true, runner });
  assert.equal(calls, 5, '损坏或违反不变量的缓存不得复用');

  // 失败调用绝不写入或污染已有有效缓存
  await assert.rejects(
    () => runScriptReview(dir, { home, env: {}, date: '2026-12-03', force: true, runner: async () => { throw new Error('boom'); } }),
    /boom/,
  );
  const afterFail = await runScriptReview(dir, { home, env: {}, date: '2026-12-03', reuseCache: true, runner });
  assert.equal(calls, 5, '失败调用不应覆盖或破坏上次有效缓存');
  assert.equal(afterFail.cached, true);
});

test('request-context: 回滚后保持基线峰值上下文保护（连续 6 次 18KB 读取不暴涨至 116KB）', () => {
  const msgs = [{ role: 'system', content: 'S'.repeat(8000) }, { role: 'user', content: 'U'.repeat(2000) }];
  let anchor = 0, peak = 0;
  for (let i = 1; i <= 6; i++) {
    msgs.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${i}.js"}` } }],
    });
    msgs.push({ role: 'tool', tool_call_id: 'c' + i, content: 'X'.repeat(18000) });
    const ctx = prepareRequestContext(msgs, { stableAnchor: anchor, tailNote: 't' + i });
    anchor = ctx.stableAnchor;
    if (ctx.afterBytes > peak) peak = ctx.afterBytes;
  }
  assert.ok(peak < 60 * 1024, `峰值上下文应保持基线预算保护 (<60KB)，实际 ${(peak / 1024).toFixed(1)}KB`);
});

test('usage-telemetry: 解析 OpenCode step_finish 真实用量、失败/重试记账、cost.mjs 兼容 OpenCode 日志且支持 VH_TELEMETRY=0', async t => {
  assert.equal(telemetryEnabled({}), true);
  assert.equal(telemetryEnabled({ VH_TELEMETRY: '0' }), false);
  assert.equal(telemetryEnabled({ VH_TELEMETRY: 'false' }), false);

  const events = [
    { type: 'step_start', sessionID: 'ses_realv230_test', part: { id: 'prt_s1', sessionID: 'ses_realv230_test', type: 'step-start' } },
    { type: 'tool_use', part: { id: 't1', tool: 'webfetch', state: { status: 'completed' } } },
    { type: 'tool_use', part: { id: 't2', tool: 'write', state: { status: 'completed' } } },
    { type: 'step_finish', sessionID: 'ses_realv230_test', part: { id: 'prt_f1', reason: 'tool-calls', cost: 0.0125, tokens: { input: 2000, output: 500, reasoning: 150, cache: { read: 8000, write: 100 } } } },
    // 重复投递同一 part.id 不应重复计量
    { type: 'step_finish', sessionID: 'ses_realv230_test', part: { id: 'prt_f1', reason: 'tool-calls', cost: 0.0125, tokens: { input: 2000, output: 500, reasoning: 150, cache: { read: 8000, write: 100 } } } },
    { type: 'error', error: { message: 'timeout' } },
    { type: 'step_finish', sessionID: 'ses_realv230_test', part: { id: 'prt_f2', reason: 'stop', cost: 0.004, tokens: { input: 1000, output: 300, reasoning: 50, cache: { read: 9000, write: 0 } } } },
  ];
  const extracted = extractOpencodeUsage(events);
  assert.equal(extracted.tokensKnown, true);
  assert.equal(extracted.sessionId, 'ses_realv230_test');
  assert.equal(extracted.requests, 2);
  assert.equal(extracted.prompt, 20100);
  assert.equal(extracted.cached, 17000);
  assert.equal(extracted.cacheWrite, 100);
  assert.equal(extracted.uncached, 3100);
  // OpenCode v2.3.0 实测：output 与 reasoning 互不包含，总生成 completion = output + reasoning
  assert.equal(extracted.output, 800);
  assert.equal(extracted.reasoning, 200);
  assert.equal(extracted.completion, 1000);
  assert.equal(extracted.costUsd, 0.0165);
  assert.equal(extracted.costBasis, 'reported');
  assert.equal(extracted.failedRequests, 1);
  assert.deepEqual(extracted.toolCalls, { webfetch: 1, write: 1 });

  // 实测 OpenCode v2.3.0 真实事件：reasoning > output 且 cost === 0（免费/包月或未配置单价）
  const realV230 = extractOpencodeUsage([
    { type: 'step_finish', sessionID: 'ses_dc9b60357ffe5GZth5aC0nBP6F', part: { id: 'prt_2364', reason: 'stop', cost: 0, tokens: { input: 16262, output: 1018, reasoning: 8892, cache: { read: 0, write: 0 } } } },
  ]);
  assert.equal(realV230.output, 1018);
  assert.equal(realV230.reasoning, 8892);
  assert.equal(realV230.completion, 9910);
  assert.equal(realV230.costUsd, 0);
  assert.equal(realV230.costBasis, 'reported-zero');
  assert.equal(costOf(realV230).basis, 'reported-zero');

  // 未知用量绝不伪造为 0（OpenCode 无 tokens / HTTP 无 usage / provider-pool 无 usage）
  const unknownOc = extractOpencodeUsage([{ type: 'step_finish', part: { id: 'prt_no_tok', reason: 'stop' } }]);
  assert.equal(unknownOc.tokensKnown, false);
  assert.equal(unknownOc.requests, 1);
  assert.equal(unknownOc.unknownTokenRequests, 1);
  assert.equal(unknownOc.prompt, null);
  assert.equal(unknownOc.completion, null);
  assert.equal(costOf(unknownOc), null);

  const unknownHttp = extractOpenAIUsage(null);
  assert.equal(unknownHttp.tokensKnown, false);
  assert.equal(unknownHttp.prompt, null);
  assert.equal(unknownHttp.unknownTokenRequests, 1);

  const noUsagePool = createProviderPool({
    candidates: [{ name: 'opendesign', key: 'k', base: 'http://fixture.invalid' }],
    retryDelayMs: 0,
    request: async () => ({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
  });
  await noUsagePool.chat([{ role: 'user', content: 'hi' }], []);
  assert.equal(noUsagePool.usage.requests, 0);
  assert.equal(noUsagePool.usage.unreportedRequests, 1);
  const normUnknownPool = normalizePoolUsage(noUsagePool.usage);
  assert.equal(normUnknownPool.tokensKnown, false);
  assert.equal(normUnknownPool.prompt, null);
  assert.equal(normUnknownPool.unknownTokenRequests, 1);

  const merged = mergeUsage({ requests: 1, prompt: 100, cached: 50, uncached: 50, completion: 20, reasoning: 0, costUsd: 0.001 }, extracted, { model: 'anthropic/claude-sonnet' });
  assert.equal(merged.requests, 3);
  assert.equal(merged.costUsd, 0.0175);
  assert.equal(merged.model, 'anthropic/claude-sonnet');

  // provider-pool 计入 failedRequests 与 retries
  let attempt = 0;
  const pool = createProviderPool({
    candidates: [{ name: 'opendesign', key: 'k', base: 'http://fixture.invalid' }],
    retryDelayMs: 0,
    request: async () => {
      attempt++;
      if (attempt === 1) throw new ProviderRequestError('timeout');
      return { choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } } };
    },
  });
  await pool.chat([{ role: 'user', content: 'hi' }], []);
  assert.equal(pool.usage.failedRequests, 1);
  assert.equal(pool.usage.retries, 1);
  assert.equal(pool.usage.requests, 1);

  // cost.mjs 兼容 OpenCode 日志格式并正确标注服务端实报费用 vs 模型不匹配估算
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-cost-oc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'out/.vh-chat.log'), [
    '══ 用户 10:00:00（topic）：制作测试',
    '· websearch 完成：找到 3 条',
    '· webfetch 完成：读取正文',
    '· write 完成：已写入 方案.md',
    '· edit 完成：修改 脚本.md',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'out/.vh-state.json'), JSON.stringify({ usage: merged }));
  const stats = analyzeCost(dir);
  assert.equal(stats.fetches, 1);
  assert.equal(stats.searches, 1);
  assert.deepEqual(stats.writes.sort(), ['方案.md', '脚本.md']);
  assert.equal(stats.cost.basis, 'reported');
  assert.match(reportCost(stats), /服务端实报/);
  assert.match(reportCost(stats), /失败 1/);

  const mismatchCost = costOf({ prompt: 1000, cached: 0, uncached: 1000, completion: 500, model: 'anthropic/claude-sonnet' });
  assert.equal(mismatchCost.basis, 'estimated-model-mismatch');
});

test('discovery-evidence: 正确解析 OpenCode webfetch 真实非 2xx 错误格式中的 HTTP 状态码', () => {
  const res = collectDiscoveryResearch([
    {
      type: 'tool_use',
      part: {
        tool: 'webfetch',
        state: {
          status: 'error',
          input: { url: 'https://www.mdpi.com/2073-4441/13/7/891' },
          error: 'StatusCode: non 2xx status code (403 GET https://www.mdpi.com/2073-4441/13/7/891)',
        },
      },
    },
    {
      type: 'tool_use',
      part: {
        tool: 'websearch',
        state: {
          status: 'error',
          input: { query: 'test' },
          error: 'upstream failed: HTTP 429 Too Many Requests',
        },
      },
    },
  ]);
  assert.equal(res.failures.length, 2);
  assert.equal(res.failures[0].status, '403');
  assert.equal(res.failures[1].status, '429');
});

test('跨阶段调研正文交接：server.mjs 将落地提示传入 chatSpawn，schedule-daemon.mjs 调用 materializeProjectResearch', () => {
  const serverSrc = fs.readFileSync(new URL('../lib/server.mjs', import.meta.url), 'utf8');
  assert.match(serverSrc, /chatSpawn\(abs,\s*materialBody,\s*mode,\s*runtime\)/);
  const daemonSrc = fs.readFileSync(new URL('../scripts/schedule-daemon.mjs', import.meta.url), 'utf8');
  assert.match(daemonSrc, /materializeProjectResearch\(ROOT,\s*projectDir,\s*item\)/);
});

test('持久账本与 vh cost --summary: 覆盖全链路 6 阶段、项目删除后可查、VH_TELEMETRY=0 可关且写失败不阻断生产', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-ledger-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 标记临时仓库根（用于 resolveLedgerRoot 自动定位，不污染真实仓库）
  fs.writeFileSync(path.join(root, 'vh.mjs'), '// test root marker\n');
  fs.writeFileSync(path.join(root, 'schedule.json'), JSON.stringify({
    discoveryTopics: [{ id: 'tid-video-1', topic: '为什么代码评审规则会失效' }],
    items: [],
    runs: [{ id: 'run-1', discoveryId: 'tid-video-1', project: 'projects/video-1', topic: '为什么代码评审规则会失效' }],
  }));

  const projDir = path.join(root, 'projects', 'video-1');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, '脚本.md'), [
    '## S1 · 开场',
    '1. 今天拆解代码评审规则为什么常常失效。',
    '2. 我们直接看三组工程实测数据。',
    '← 依赖：无',
  ].join('\n'));
  fs.writeFileSync(path.join(projDir, '方案.md'), '核心判断：规则有效与否取决于是否挂钩构建门禁。\n');

  // 1. 批量选题（不归入单支视频，避免跨视频重复平摊）
  appendUsageLedger(root, {
    stage: 'discovery:questions',
    status: 'completed',
    sessionId: 'ses_disc_q1',
    model: 'opencode-go/beam-contributor',
    elapsedMs: 12000,
    usage: extractOpencodeUsage([
      { type: 'step_finish', sessionID: 'ses_disc_q1', part: { id: 'q1', cost: 0, tokens: { input: 5000, output: 800, reasoning: 400, cache: { read: 0, write: 0 } } } },
    ]),
  });

  // 2. 单题调查（通过 topicId 与后续项目自动归并到同一支视频）
  appendUsageLedger(root, {
    stage: 'discovery:research',
    status: 'completed',
    topicId: 'tid-video-1',
    topic: '为什么代码评审规则会失效',
    sessionId: 'ses_disc_r1',
    model: 'opencode-go/beam-contributor',
    elapsedMs: 45000,
    usage: extractOpencodeUsage([
      { type: 'tool_use', part: { id: 'ws1', tool: 'websearch', state: { status: 'completed' } } },
      { type: 'tool_use', part: { id: 'wf1', tool: 'webfetch', state: { status: 'error' } } },
      { type: 'step_finish', sessionID: 'ses_disc_r1', part: { id: 'r1', cost: 0, tokens: { input: 15000, output: 1200, reasoning: 800, cache: { read: 10000, write: 0 } } } },
    ]),
  });

  // 3. 主制作（含一次中途失败 + 一次续跑，验证返工计数）
  appendUsageLedger(projDir, {
    stage: 'production:opencode',
    status: 'failed',
    project: 'video-1',
    topicId: 'tid-video-1',
    topic: '为什么代码评审规则会失效',
    sessionId: 'ses_prod_1a',
    model: 'opencode-go/beam-contributor',
    elapsedMs: 60000,
    error: 'timeout',
    usage: extractOpencodeUsage([
      { type: 'error', error: { message: 'timeout' } },
      { type: 'step_finish', sessionID: 'ses_prod_1a', part: { id: 'p1', cost: 0.02, tokens: { input: 10000, output: 1000, reasoning: 500, cache: { read: 50000, write: 0 } } } },
    ]),
  });
  appendUsageLedger(projDir, {
    stage: 'production:opencode',
    status: 'completed',
    project: 'video-1',
    topicId: 'tid-video-1',
    topic: '为什么代码评审规则会失效',
    sessionId: 'ses_prod_1b',
    model: 'opencode-go/beam-contributor',
    elapsedMs: 120000,
    usage: extractOpencodeUsage([
      { type: 'tool_use', part: { id: 'w1', tool: 'write', state: { status: 'completed' } } },
      { type: 'step_finish', sessionID: 'ses_prod_1b', part: { id: 'p2', cost: 0.05, tokens: { input: 20000, output: 4000, reasoning: 2000, cache: { read: 200000, write: 0 } } } },
    ]),
  });

  // 4. 文稿审校（真实经由 runScriptReview 写账本）
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  writeSettings({ preferredProvider: 'opencode', models: { opencode: 'deepseek-v4.1-flash-free' } }, home);
  await runScriptReview(projDir, {
    home,
    env: { HOME: home },
    date: '2026-12-02',
    runner: async () => ({
      text: JSON.stringify({ verdict: 'pass', summary: '结构清晰', strengths: ['有数据'], issues: [] }),
      sessionId: 'ses_review_1',
      usage: extractOpencodeUsage([
        { type: 'step_finish', sessionID: 'ses_review_1', part: { id: 'rv1', cost: 0, tokens: { input: 8000, output: 300, reasoning: 1700, cache: { read: 0, write: 0 } } } },
      ]),
    }),
  });

  // 5. 投稿分区推荐（真实经由 recommendPartition 写账本）
  await recommendPartition({
    title: '为什么代码评审规则会失效',
    tags: '软件工程,代码评审',
    desc: '结合工程数据拆解代码评审规则失效原因。',
    projectDir: projDir,
    cwd: root,
    catalog: {
      taxonomy: 'legacy-tid',
      human: false,
      live: true,
      list: [{ id: 208, name: '软件应用', parent: '科技' }],
    },
    chat: async () => ({
      text: JSON.stringify({ primaryId: 208, reason: '核心面向软件工程实践者', alternatives: [] }),
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash',
      usage: { prompt_tokens: 1200, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 0 } },
    }),
  });

  // 模拟发布交付后彻底删除项目目录！
  fs.rmSync(projDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(projDir), false);

  // 删除项目目录后，汇总接口与 CLI 仍可完整查询端到端资源消耗
  const summary = analyzeSummary(root, { last: 5 });
  assert.equal(summary.totalEntries, 6);
  assert.equal(summary.batchIdeationRuns, 1);
  assert.equal(summary.totalVideos, 1);
  const v = summary.videos[0];
  assert.equal(v.topicId, 'tid-video-1');
  assert.equal(v.project, 'video-1');
  assert.equal(v.productionRuns, 2);
  assert.equal(v.reworkRuns, 1);
  assert.equal(v.failedRequests, 1);
  assert.equal(v.toolCalls, 3);
  assert.equal(v.toolErrors, 1);
  // 验证无重复计量：research(25k+2k) + prod1a(60k+1.5k) + prod1b(220k+6k) + review(8k+2k) + partition(1.2k+0.12k) = 325,820
  assert.equal(v.totalTokens, 325820);
  const text = reportSummary(summary);
  assert.match(text, /端到端生产资源汇总/);
  assert.match(text, /node scripts\/audit-opencode-session\.mjs ses_prod_1b/);
  assert.match(text, /返工\/续跑 \+1/);

  // 验证 CLI `node vh.mjs cost --summary --root <root> --json`
  const cliOut = execFileSync(process.execPath, ['vh.mjs', 'cost', '--summary', '--root', root, '--json'], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
  });
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.totalEntries, 6);
  assert.equal(parsed.videos[0].totalTokens, 325820);

  // VH_TELEMETRY=0 完全关闭账本写入
  const beforeCount = readUsageLedger(root).length;
  const offRes = appendUsageLedger(root, { stage: 'partition-pick', status: 'completed' }, { env: { VH_TELEMETRY: '0' } });
  assert.equal(offRes.ok, false);
  assert.equal(offRes.skipped, 'disabled');
  assert.equal(readUsageLedger(root).length, beforeCount);

  // 账本路径不可写时 fail-silent，绝不抛错阻断生产
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-ledger-bad-'));
  t.after(() => fs.rmSync(badRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(badRoot, 'vh.mjs'), '// marker\n');
  fs.writeFileSync(path.join(badRoot, 'out'), 'not-a-directory');
  const failRes = appendUsageLedger(badRoot, { stage: 'partition-pick', status: 'completed' });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.skipped, 'io-error');
});
