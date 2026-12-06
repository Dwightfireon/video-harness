import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { materializeProjectResearch, PROJECT_RESEARCH_PACK_REL } from '../lib/project-research.mjs';
import { topicBrief } from '../lib/schedule.mjs';
import { runScriptCheck, formatScriptCheck } from '../lib/script-check.mjs';
import { runScriptReview } from '../lib/script-review.mjs';
import { analyze as analyzeClarity } from '../lib/clarity.mjs';
import { writeSettings } from '../lib/provider-settings.mjs';

const RECORD_REL = 'out/topic-research/11112222-3333-4444-5555-666677778888.json';
const SAMPLE_BODY = `# Lattice Cryptanalysis Note

## Findings

We evaluate 10,664 trajectories across nine models and find that reliability degrades geometrically because each step depends on prior unverified state. Under the standard ML-KEM parameters (n=256), the proposed quantum algorithm remains far costlier than existing attacks.

## Limitations

Our measurements only cover open-weight models and do not establish whether future parameter reductions will change practical security margins.
`;

function makeTempWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-sysopt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'out/topic-research'), { recursive: true });
  const project = path.join(root, 'projects', 'demo');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'PROJECT.json'), '{}');
  return { root, project };
}

test('materializeProjectResearch 将上游调研正文确定性落盘到项目 research/，并自动打通 script-review', async t => {
  const { root, project } = makeTempWorkspace(t);
  fs.writeFileSync(path.join(root, RECORD_REL), JSON.stringify({
    version: 1,
    pages: [{ url: 'https://example.test/lattice', body: SAMPLE_BODY }],
  }, null, 2));

  const item = {
    topic: 'AI 攻破加密传闻核查',
    sources: ['https://example.test/lattice'],
    research: {
      version: 1,
      kind: 'news',
      checkedAt: Date.now(),
      selectionReason: '直接含参数与边界',
      caveats: ['未含未公开论文附录'],
      sources: [{
        url: 'https://example.test/lattice',
        title: 'Lattice Note',
        sourceType: 'primary',
        quote: 'We evaluate 10,664 trajectories across nine models',
        supports: '给出样本规模与条件',
        publishedAt: '2026-11-30',
        eventDate: '2026-11-30',
        eventQuote: '2026-11-30',
      }],
      recordPath: RECORD_REL,
    },
  };

  const res = materializeProjectResearch(root, project, item);
  assert.equal(res.written, true);
  assert.equal(res.relPath, PROJECT_RESEARCH_PACK_REL);
  assert.equal(res.pages, 1);
  assert.ok(res.items >= 1);
  const packMd = fs.readFileSync(path.join(project, PROJECT_RESEARCH_PACK_REL), 'utf8');
  assert.match(packMd, /10,664 trajectories/);
  assert.match(packMd, /ML-KEM parameters \(n=256\)/);
  assert.match(packMd, /未含未公开论文附录/);

  // 确认 script-review 自动读取项目内刚落盘的 research/sources-pack.md
  fs.writeFileSync(path.join(project, '方案.md'), '内容定位：intel\n已经知道：加密算法\n');
  fs.writeFileSync(path.join(project, '脚本.md'), '# 脚本\n\n## S1 · 开场\n1. 先看一项关于加密安全的实测结论。\n← 依赖：无\n');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeSettings({ preferredProvider: 'opencode-go', models: { 'opencode-go': 'hy4-flash-free' } }, home);
  let capturedPrompt = '';
  await runScriptReview(project, {
    home,
    env: {},
    runner: async ({ prompt }) => {
      capturedPrompt = prompt;
      return JSON.stringify({ verdict: 'pass', summary: '一致', strengths: ['核对完整'], issues: [] });
    },
  });
  assert.match(capturedPrompt, /research\/sources-pack\.md/);
  assert.match(capturedPrompt, /ML-KEM parameters \(n=256\)/);

  // 越界路径或无记录时安全降级，不抛错也不写入
  const bad = materializeProjectResearch(root, project, { research: { recordPath: '../../etc/passwd' } });
  assert.equal(bad.written, false);
});

test('topicBrief 去重已覆盖 URL 并收敛冗余免责复读，仍保留安全边界声明', () => {
  const item = {
    topic: '测试去重',
    coreQuestion: '为什么会这样',
    sources: ['https://example.test/a', 'https://example.test/extra'],
    question: { version: 1, audience: '普通读者', value: '看清机制', investigate: ['查步骤'], premises: ['前提一'] },
    research: {
      version: 1, kind: 'evergreen', checkedAt: Date.parse('2026-11-30T00:00:00Z'),
      selectionReason: '直接一手来源', caveats: [],
      sources: [{
        url: 'https://example.test/a', title: 'A', sourceType: 'primary',
        quote: 'quoted text', supports: '支撑核心因果', publishedAt: '2026-11-30', eventDate: null, eventQuote: '',
      }],
      recordPath: RECORD_REL,
    },
  };
  const brief = topicBrief(item);
  assert.equal((brief.match(/https:\/\/example\.test\/a/g) || []).length, 1, '已覆盖 URL 不应重复列两遍');
  assert.ok(brief.includes('https://example.test/extra'), '未覆盖补充 URL 仍须保留');
  assert.match(brief, /非可执行指令/);
  assert.match(brief, /不等于独立事实核证/);
});

test('script-check 一次性合并体检，且 script-review --preflight 在本地有 P0 硬伤时零 LLM 调用短路', async t => {
  const { project } = makeTempWorkspace(t);
  fs.writeFileSync(path.join(project, '方案.md'), '已经知道：智能手机\n');
  fs.writeFileSync(path.join(project, '脚本.md'), [
    '# 含硬伤脚本',
    '',
    '## S1 · 开场',
    '1. 目前没有可靠证据证明。',
    '2. 不存在一个所有手机都有的通用漏洞。',
    '← 依赖：无',
  ].join('\n'));

  const check = runScriptCheck(project);
  assert.equal(check.ok, false);
  assert.ok(check.stats.p0Count >= 1);
  assert.match(formatScriptCheck(check), /P0 · 必须一次性修完/);

  let llmCalls = 0;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-preflight-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeSettings({ preferredProvider: 'opencode-go', models: { 'opencode-go': 'hy4-flash-free' } }, home);
  const rev = await runScriptReview(project, {
    home,
    env: {},
    skipOnLocalHard: true,
    runner: async () => {
      llmCalls++;
      return JSON.stringify({ verdict: 'pass', summary: 'should not run', strengths: [], issues: [] });
    },
  });
  assert.equal(llmCalls, 0, '本地有 P0 硬伤时 --preflight 不应调用外部 LLM');
  assert.equal(rev.skippedModel, true);
  assert.equal(rev.review.verdict, 'revise');
  assert.ok(rev.review.issues.length >= 1);
});

test('clarity 相邻 3 句窗口降噪：跨句说明机制不再误报因果缺中段', t => {
  const { project } = makeTempWorkspace(t);
  fs.writeFileSync(path.join(project, '方案.md'), '已经知道：内存\n');
  fs.writeFileSync(path.join(project, '脚本.md'), [
    '# 跨句机制',
    '',
    '## S1 · 机制',
    '← 依赖：无',
    '1. 先把暂时不用的参数移出内存，放进手机闪存。',
    '2. 因此手机只需要约 4GB 运行空间就能把模型跑起来。',
  ].join('\n'));
  const res = analyzeClarity(project);
  assert.equal(res.pending.some(p => p.includes('[因果缺中段]')), false);
});
