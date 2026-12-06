import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { normalizeTopicResearch } from '../lib/topic-contract.mjs';
import { topicBrief } from '../lib/schedule.mjs';
import { resolveContentProfile } from '../lib/content-profile.mjs';
import { researchPack } from '../lib/research-pack.mjs';
import { analyze as analyzeClarity } from '../lib/clarity.mjs';
import { runScriptCheck, formatScriptCheck } from '../lib/script-check.mjs';
import { analyzeHumanize } from '../lib/humanize-check.mjs';
import { parseScript as parseStateScript } from '../lib/state.mjs';
import { buildScenesSrc } from '../lib/scene-builder.mjs';
import { upgradeTimeline, timelineTemplateKind } from '../lib/generator-upgrade.mjs';

function makeTempDir(prefix = 'vh-cog-fix-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('RC-1: normalizeTopicResearch 与 topicBrief 优先传递调查后修订的 postWhy / postOutline 并保留原始字段', () => {
  const srcUrl = 'https://www.biorxiv.org/content/10.1101/2024.07.11.603073v1.full';
  const normalized = normalizeTopicResearch({
    version: 1,
    kind: 'news',
    checkedAt: Date.now(),
    postWhy: '修订看点：实测显示近一半细胞无法高置信归类，不只是胚外组织偏弱。',
    postOutline: '先立真实差距（身份覆盖率与配比），再给评估边界。',
    sources: [{ url: srcUrl, quote: 'Our multiscale classification results revealed a large portion of low confidence cells.' }],
  }, [srcUrl]);
  assert.ok(normalized);
  assert.equal(normalized.postWhy, '修订看点：实测显示近一半细胞无法高置信归类，不只是胚外组织偏弱。');
  assert.equal(normalized.postOutline, '先立真实差距（身份覆盖率与配比），再给评估边界。');

  const brief = topicBrief({
    topic: '实验室造的人类胚胎模型，和真胚胎到底差在哪一步',
    why: '原始看点：猜测差异集中在胎盘一侧。',
    outline: '原始讲法：先讲胎盘和表观遗传。',
    kind: 'news',
    discoveryMode: 'recent',
    sources: [srcUrl],
    research: normalized,
  });
  assert.match(brief, /选题看点（基于已读原文修订）：修订看点：实测显示近一半细胞无法高置信归类/);
  assert.match(brief, /建议讲法（基于已读原文修订）：先立真实差距（身份覆盖率与配比）/);
  assert.doesNotMatch(brief, /原始看点：猜测差异集中在胎盘一侧/);
  assert.doesNotMatch(brief, /原始讲法：先讲胎盘和表观遗传/);
});

test('RC-2: 近期新闻发现的自然科学论文自动识别为 science 而非强制 intel，但纯产品发布新闻仍归 intel', () => {
  const sci = resolveContentProfile({
    kind: 'news',
    discoveryMode: 'recent',
    discipline: 'natural-science',
    text: '实验室造的人类胚胎模型，和真胚胎到底差在哪一步\n用五项转录组指标横评四个主流胚泡样方案。https://www.biorxiv.org/content/10.1101/2024.07.11.603073v1.full',
  });
  assert.equal(sci, 'science');

  const prod = resolveContentProfile({
    kind: 'news',
    discoveryMode: 'recent',
    text: '某公司发布新一代代码模型套餐并宣布降价，官方定价更新与新品上线对比',
  });
  assert.equal(prod, 'intel');

  const explicit = resolveContentProfile({
    explicit: 'intel',
    kind: 'news',
    discipline: 'natural-science',
    text: '实验室造的人类胚胎模型，和真胚胎到底差在哪一步',
  });
  assert.equal(explicit, 'intel');
});

test('RC-3: research-pack 过滤 ScienceDaily 侧栏推荐与版权噪声，保留 Markdown 数据表并优先分配一手论文预算', () => {
  const root = makeTempDir();
  const rel = 'out/topic-research/mock-s2.json';
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const record = {
    pages: [
      {
        url: 'https://www.sciencedaily.com/releases/2026/11/261128193133.htm',
        body: [
          'Scientists develop reality check for lab-grown human embryo models.',
          'The atlas benchmarks four blastoid protocols across early developmental stages E4 to E12 and found substantial differences between protocols and natural blastocysts.',
          '## Explore More',
          'Quantum battery breaks charging record in new physics study with 99.8% efficiency across 1,200 cycles.',
          '## Related Stories',
          'Ancient shark tooth discovered in desert cave dating back 14 million years.',
          'Copyright 2026 ScienceDaily or by other parties, where indicated. All rights reserved. Controlled by third-party syndication partners.',
        ].join('\n\n'),
      },
      {
        url: 'https://www.biorxiv.org/content/10.1101/2024.07.11.603073v1.full',
        body: [
          '## Results',
          'We integrated 14,250 human embryonic single cells across E4 to E12 as a reference atlas to score four blastoid protocols using five transcriptomic metrics.',
          '| Protocol | High-confidence % | Epiblast % | Hypoblast % |\n|---|---|---|---|\n| H/TDM | 40-55% | 32% | 14% |\n| N2B | 42-51% | 48% | 0% |\n| EPSC | 5% | 12% | 2% |',
          'Our multiscale classification revealed that H/TDM, N2B, and PALLY produced 40-55% high-confidence cells, whereas EPSC yielded only 5% because most cells failed to match any reference embryonic lineage.',
        ].join('\n\n'),
      },
    ],
  };
  fs.writeFileSync(abs, JSON.stringify(record), 'utf8');
  const pack = researchPack(root, rel, { maxChars: 4000 });
  assert.equal(pack.available, true);
  const combined = pack.items.map(x => x.text).join('\n');
  assert.match(combined, /14,250/);
  assert.match(combined, /\| Protocol \| High-confidence %/);
  assert.doesNotMatch(combined, /Quantum battery/);
  assert.doesNotMatch(combined, /Ancient shark tooth/);
  assert.doesNotMatch(combined, /All rights reserved/);
  assert.equal(pack.items[0].url.includes('biorxiv.org'), true);
});

test('RC-5: clarity 识别自然段受众基线、不误杀中文普通引号短语、阻断 unknown 仅写进术语表，script-check 展示高价值待核线索', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, '方案.md'), [
    '# 方案',
    '## 受众基线',
    '默认观众听说过干细胞，但不知道囊胚是什么、不清楚转录组图谱怎么打分。',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, '脚本.md'), [
    '# 脚本',
    '## 术语',
    '| 术语 | 口播白话解释 | 首次出现 |',
    '|---|---|---|',
    '| 囊胚 | 受精后第五天左右形成的中空细胞球 | S1 |',
    '| 滋养层 | 囊胚外层将来形成胎盘的那圈细胞 | S2 |',
    '',
    '## S1 · 开头',
    '← 依赖：无',
    '1. 大家常问这个模型到底「像不像」真胚胎。',
    '2. 研究者直接拿囊胚当对照。',
    '3. 很多人以为「模型里有某种细胞」就够了。',
    '',
    '## S2 · 细节',
    '← 依赖：S1',
    '4. 实验测了滋养层的比例。',
    '5. 滋养层在这组数据里偏低，所以应该谨慎采信。',
  ].join('\n'), 'utf8');

  const cl = analyzeClarity(dir);
  assert.ok(cl.known.some(k => k.includes('干细胞')));
  assert.ok(cl.unknown.some(u => u.includes('囊胚')));
  assert.equal(cl.fail.some(m => m.includes('像不像') || m.includes('模型里有某种细胞')), false);
  assert.equal(cl.fail.some(m => m.includes('囊胚') && m.includes('不能只写进')), true);
  assert.equal(cl.warn.some(m => m.includes('滋养层')), true);

  const check = runScriptCheck(dir);
  const txt = formatScriptCheck(check);
  assert.match(txt, /【语义风险线索（非硬阻断/);
  assert.match(txt, /结论链待核|受众前提待核|口播解释待核/);
});

test('RC-5b: humanize-check 不误报真实物理/工程用词、合法科学逻辑区分与明确方法学边界引用', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, '脚本.md'), [
    '# 脚本',
    '## S1 · 物理机制',
    '1. 冷却液顺着管道流动，直接带走热量。',
    '2. 传感器每毫秒回传温度，形成控制闭环。',
    '3. 论文也提醒，没有证据证明存在风险，不等于已经证明安全。',
    '4. 作者明确指出，这组打分仅限转录组层面。',
    '',
    '## S2 · 实验范围',
    '5. 这里的结论仅限体外培养的早期窗口。',
    '',
    '## S3 · 验证边界',
    '6. 团队也强调目前仍需更多功能验证，不能直接套用。',
  ].join('\n'), 'utf8');
  const h = analyzeHumanize(dir);
  assert.equal(h.findings.some(f => f.kind === 'container-verb' && f.msg.includes('带走')), false);
  assert.equal(h.findings.some(f => f.kind === 'ai-cliche' && f.msg.includes('闭环')), false);
  assert.equal(h.findings.some(f => f.kind === 'double-negation-inversion'), false);
  assert.equal(h.findings.some(f => f.kind === 'template-hedge-ending'), false);
});

test('RC-8: state.mjs 与升级后的 timeline.mjs 隔离非场景 ## 附录；scene-builder 不生成 title.set TypeError 且带 @scene 标签', async () => {
  const sampleMd = [
    '# 脚本',
    '## S1 · 第一场',
    '1. 第一句正常旁白。',
    '2、第二句顿号编号。',
    '## 数字与来源',
    '1. 论文给出 14,250 个单细胞。',
    '2. 见 bioRxiv 原文。',
  ].join('\n');

  const parsed = parseStateScript(sampleMd);
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].lines.map(x => x.t), ['第一句正常旁白。', '第二句顿号编号。']);

  const tplSrc = fs.readFileSync(path.resolve('test/fixtures/timeline-v1.mjs'), 'utf8');
  const tmpDir = makeTempDir();
  fs.writeFileSync(path.join(tmpDir, 'timeline.mjs'), tplSrc, 'utf8');
  assert.equal(timelineTemplateKind(tplSrc), 'original');
  const up = upgradeTimeline(tmpDir);
  assert.equal(up.changed, true);
  assert.equal(fs.existsSync(up.backup), true);
  assert.equal(timelineTemplateKind(fs.readFileSync(path.join(tmpDir, 'timeline.mjs'), 'utf8')), 'timeline-v2');
  const mod = await import(pathToFileURL(path.join(tmpDir, 'timeline.mjs')).href);
  const groups = mod.scriptGroups(sampleMd);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].lines, ['第一句正常旁白。', '第二句顿号编号。']);

  const customDir = makeTempDir();
  fs.writeFileSync(path.join(customDir, 'timeline.mjs'), '// custom user script\nexport function scriptGroups(){return [];}\n', 'utf8');
  const upCustom = upgradeTimeline(customDir);
  assert.equal(upCustom.changed, false);
  assert.equal(upCustom.reason, 'unknown-template');

  const sbDir = makeTempDir();
  fs.writeFileSync(path.join(sbDir, '脚本.md'), [
    '# 脚本',
    '## S1 · 对比四个方案的高置信比例',
    '1. 三个方案只有 40% 到 55%，第四个只有 5%。',
    '2. 我们把四组数字直接摆在一起对比。',
    '## S2 · 处理步骤拆解',
    '3. 第一步采集单细胞数据，第二步对齐图谱，第三步打分。',
    '4. 每一步都对应不同的数据口径。',
    '## S3 · 目录结构说明',
    '5. 工程里分成 research/、scenes.src.js 和 engine.tpl.html 三个位置。',
    '6. 改动源码后由生成器统一输出。',
  ].join('\n'), 'utf8');
  const { text: generated, report } = buildScenesSrc(sbDir, { force: true });
  assert.equal(report.ok, true);
  assert.doesNotMatch(generated, /title\.set\(/);
  assert.doesNotMatch(generated, /claims\.json/);
  assert.match(generated, /\/\/ @scene S1\b/);
  assert.match(generated, /\/\/ @scene S2\b/);
  assert.match(generated, /\/\/ @scene S3\b/);
});
