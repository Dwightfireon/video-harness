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

test('精准检出新式口播 AI 腔：容器动词聚簇、报幕元话语、匿名打哑谜、英文硬翻病句与多场泼冷水免责', () => {
  const script = [
    '# 口播新灾区测试',
    '',
    '## S1 · 开场',
    '1. 今年十一月，一句『代码已被解决』刷屏。',
    '2. 说这话的人，自己写了二十多年代码。',
    '3. 这是他个人在圈子里的观察，先别当行业结论。',
    '',
    '## S2 · 实验',
    '1. 研究者造了六千多道题，另一拨研究发现翻代码更关键。',
    '2. 他说他没有把握的答案，误差范围还跨过零。',
    '3. 这是合成任务，先别当成真实团队的结局。',
    '',
    '## S3 · 反方最有力的顾虑',
    '1. 写到这儿，我得把话往回说一句，我不打算糊过去。',
    '2. 当年最爱的那段手艺，如今被拿走了，值钱的部分挪了位置。',
    '3. 把前面几场连起来，这些活模型到现在也没接走，大项目多半还接不住。',
    '4. 数据不可靠，省下的时间去哪，至今没人算清。',
  ].join('\n');
  const res = analyzeHumanizeText(script);
  assert.equal(res.ok, false);
  const kinds = new Set(res.findings.map(f => f.kind));
  assert.ok(kinds.has('translationese-calque'), '应检出代码已被解决/没有把握的答案/误差范围跨过零等硬翻');
  assert.ok(kinds.has('meta-announce'), '应检出写到这儿/把前面几场连起来等报幕词');
  assert.ok(kinds.has('container-verb'), '应检出接走/接不住/被拿走/挪了位置容器动词聚簇');
  assert.ok(kinds.has('vague-attribution'), '应检出说这话的人/另一拨研究等模糊归属');
  assert.ok(kinds.has('hedging-paralysis'), '应检出 3 场结尾重复泼冷水免责');
  assert.ok(kinds.has('outline-title'), '应检出场标题照搬提示词标签');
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

test('检出跨行否定平行、跨行三连排比、跨句双重否定反转与句号硬切残句，且正常表述不误报', () => {
  const broken = [
    '# 跨行与逻辑回归',
    '',
    '## S1 · 跨行套路',
    '1. 这不是单纯的模型压缩。',
    '2. 而是多环节一起做的协同优化。',
    '3. 他们争的，可能不是下一个聊天软件。',
    '4. 而是设备底层的基础设施。',
    '5. 从十亿参数的文本模型。',
    '6. 到视觉理解。',
    '7. 再到文档识别。',
    '',
    '## S2 · 残句与双重否定',
    '1. 只要程序存在安全缺陷。',
    '2. 就可能让它做出不该做的事。',
    '3. 但触发一个漏洞。',
    '4. 不等于能控制整部手机。',
    '5. 3 月 18 日，某安全团队。',
    '6. 公开了一套攻击链。',
    '7. 目前没有可靠证据证明。',
    '8. 不存在一个所有手机都有的通用漏洞。',
  ].join('\n');
  const res = analyzeHumanizeText(broken);
  assert.equal(res.ok, false);
  const kinds = new Set(res.findings.map(f => f.kind));
  assert.ok(kinds.has('negative-parallel'), '应检出跨行不是…而是…');
  assert.ok(kinds.has('tricolon'), '应检出跨行从…到…再到…');
  assert.ok(kinds.has('double-negation'), '应检出跨行双重否定逻辑反转');
  assert.ok(kinds.has('fragment-split'), '应检出 ≥3 处句号硬切残句');

  const benign = [
    '# 正常口语边界',
    '',
    '## S1 · 正常单重否定与偶发一次对比',
    '1. 目前没有可靠证据证明存在通用漏洞。',
    '2. 这不是终点。',
    '3. 而是一个开始。',
    '4. 你是不是也遇到过类似情况？',
    '5. 是的，很常见。',
  ].join('\n');
  const okRes = analyzeHumanizeText(benign);
  assert.equal(okRes.ok, true, '单次否定平行与正常单重否定、反问「是不是」不得误报 Hard');
  assert.equal(okRes.hardCount, 0);
  assert.equal(okRes.findings.some(f => f.kind === 'double-negation'), false);
  assert.equal(okRes.findings.some(f => f.kind === 'fragment-split'), false);
});
