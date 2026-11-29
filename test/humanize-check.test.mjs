import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeHumanizeText, report } from '../lib/humanize-check.mjs';

test('自然口语短句通过体检，无 Hard/Soft 误报', () => {
  const script = [
    '# 示例',
    '',
    '## S1 · 开场',
    '1. 先看一个奇怪的现象。',
    '2. 同一个模型，换种问法答案全变了。',
    '3. 问题到底出在哪？',
    '4. 我们拿三组实测拆开看。',
    '',
    '## S2 · 拆解',
    '1. 第一步，先看它读到了什么。',
    '2. 提示词里少了一句限定，它就开始猜。',
    '3. 猜错一次，后面全跟着跑偏。',
  ].join('\n');
  const res = analyzeHumanizeText(script);
  assert.equal(res.ok, true);
  assert.equal(res.hardCount, 0);
  assert.equal(res.softCount, 0);
  assert.match(report(res), /未检出明显 AI 官腔/);
});

test('准确检出否定平行泛滥、AI官腔、翻译腔、三连排比与超长字幕墙', () => {
  const script = [
    '# AI 味重灾区',
    '',
    '## S1 · 开场',
    '1. 值得注意的是，这项技术在底层逻辑上发挥着至关重要的作用。',
    '2. 这不是简单的工具升级，而是一场范式转移。',
    '3. 重点不在于模型有多大，而在于它能不能赋能整个生态。',
    '4. 它不仅速度快，而且成本低，更改变了所有人的工作方式。',
    '5. 我们对开源社区的最新发布的非常复杂的推理架构的版本进行了深入分析。',
    '6. 这是一条非常非常长的字幕旁白用来测试当作者把两三句话硬塞在一条编号下面的时候烧录字幕会折成三四行直接把视频画面下半截全部挡住的情况。',
  ].join('\n');
  const res = analyzeHumanizeText(script);
  assert.equal(res.ok, false);
  const kinds = new Set(res.findings.map(f => f.kind));
  assert.ok(kinds.has('ai-cliche'));
  assert.ok(kinds.has('negative-parallel'));
  assert.ok(kinds.has('tricolon'));
  assert.ok(kinds.has('europeanized'));
  assert.ok(kinds.has('long-modifier'));
  assert.ok(kinds.has('subtitle-wall'));
  assert.ok(res.hardCount >= 3);
  assert.match(report(res), /\[Hard\]/);
});

test('检测同场连续 4 句等长节奏呆板与单句偏长提醒', () => {
  const script = [
    '# 节奏测试',
    '',
    '## S1 · 展开',
    '1. 第一步先看这个工具在本地怎么启动和运行起来。',
    '2. 第二步再看它处理长文本时内存会涨到什么程度。',
    '3. 第三步对比两套配置在普通笔记本上的实际耗时。',
    '4. 第四步看看断网之后缓存能不能接上继续跑下去。',
    '5. 这句话故意写到三十多个汉字用来触发单句偏长提醒但没到硬红线。',
  ].join('\n');
  const res = analyzeHumanizeText(script);
  assert.equal(res.ok, true); // 仅有 Soft 提示不阻断
  assert.ok(res.findings.some(f => f.kind === 'monotone-rhythm'));
  assert.ok(res.findings.some(f => f.kind === 'subtitle-long'));
});
