import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { maskJS } from '../lib/js-mask.mjs';
import { parseChatSSE, ResponseParseError } from '../lib/provider-response.mjs';
import { extractNumbers } from '../lib/claims.mjs';
import { textOverlaps, layoutFindings } from '../lib/layout-geometry.mjs';
import { breakLine, vwidth } from '../lib/subtitle.mjs';
import { normalizeTtsText } from '../lib/tts-text.mjs';
import { analyzeHumanizeText } from '../lib/humanize-check.mjs';
import { analyzeScriptCraftText, CRAFT_EPOCH } from '../lib/script-craft.mjs';
import { runScriptCheck, formatScriptCheck } from '../lib/script-check.mjs';
import { checkPublish } from '../lib/publish.mjs';
import { formatCoverTitle } from '../lib/cover.mjs';

test('maskJS：charCode 扫描器保留换行位置，完整屏蔽注释、字符串与正则字面量', () => {
  const src = [
    'const a = "hello \\"world\\""; // comment with "quote"',
    'const b = 10 / 2; const r = /foo[a/b]bar/gi.test("x");',
    'return /abc\\n/m; /* multi\nline\ncomment */',
    'const c = `tpl\nline2`;',
  ].join('\r\n');
  const masked = maskJS(src);
  assert.equal(masked.length, src.length);
  assert.equal(masked.split('\r\n').length, src.split('\r\n').length);
  assert.ok(masked.includes('const a = '));
  assert.ok(!masked.includes('hello'));
  assert.ok(!masked.includes('comment'));
  assert.ok(!masked.includes('foo'));
  assert.ok(!masked.includes('tpl'));
  assert.ok(masked.includes('10 / 2;'));
});

test('parseChatSSE：单遍零拷贝解析器兼容 CRLF、多行 data、工具拼接、推理与异常拦截', () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"想一下"}}]}\r\n\r\n',
    'data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}\r\n\r\n',
    'data: {"choices":[{"index":0,\ndata: "delta":{"content":"世界","tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{\\"a\\":"}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const parsed = parseChatSSE(stream);
  assert.equal(parsed.choices[0].message.content, '你好世界');
  assert.equal(parsed.choices[0].message.reasoning_content, '想一下');
  assert.equal(parsed.choices[0].message.tool_calls.length, 1);
  assert.deepEqual(JSON.parse(parsed.choices[0].message.tool_calls[0].function.arguments), { a: 1 });
  assert.deepEqual(parsed.usage, { prompt_tokens: 10, completion_tokens: 5 });

  assert.throws(() => parseChatSSE('data: {bad json\n\n'), err => err instanceof ResponseParseError && err.code === 'malformed_sse');
  assert.throws(() => parseChatSSE('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'),
    err => err instanceof ResponseParseError && err.code === 'incomplete_stream');
});

test('layoutFindings：sweep-line 组件碰撞与暴力双循环结果完全一致且保留顺序', () => {
  const components = Array.from({ length: 30 }, (_, i) => ({
    id: `body/0/${i}`, scene: 1,
    x: (i % 5) * 180, y: Math.floor(i / 5) * 70 + (i % 2 ? 15 : 0),
    w: 220, h: 90,
    ancestors: i % 6 === 5 ? [`body/0/${i - 1}`] : ['body/0'],
    text: `C${i}`, clipped: false, overlapGroup: null,
  }));
  const res = layoutFindings({ width: 1920, height: 1080, safeBottom: 980, texts: [], components, decorations: [] });
  const got = res.filter(f => f.kind === 'component-overlap').map(f => `${f.element}|${f.other}`);
  const expected = [];
  for (let i = 0; i < components.length; i++) {
    for (let j = i + 1; j < components.length; j++) {
      const a = components[i], b = components[j];
      if (a.ancestors.includes(b.id) || b.ancestors.includes(a.id)) continue;
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > 8 && oy > 8) expected.push(`${a.id}|${b.id}`);
    }
  }
  assert.deepEqual(got, expected);
  assert.ok(expected.length > 10);
  // Small boxes also trigger sweep >= 16 identically
  const smallBoxes = Array.from({ length: 20 }, (_, i) => ({ x: 100, y: i * 10, w: 120, h: 40, id: `t${i}` }));
  assert.ok(textOverlaps(smallBoxes).length > 0);
});

test('subtitle：语义均衡断行消除尾行孤字、不悬开引号、不断在助词前，且浏览器与 Node 100% 一致', () => {
  const fx = fs.readFileSync(new URL('../assets/fx-block.html', import.meta.url), 'utf8');
  const code = fx.slice(fx.indexOf('function subtitleBreaker(maxW) {'), fx.indexOf('/* 接管字幕：'));
  const ctx = vm.createContext({});
  vm.runInContext(code, ctx);

  // 无标点长句按语义从句均衡切分（不留尾行孤字）
  const balanced = breakLine('今天我们要拆解大模型推理为什么离不开显存分页。', 18, 2);
  assert.equal(balanced.length, 2);
  assert.equal(balanced.join(''), '今天我们要拆解大模型推理为什么离不开显存分页。');
  assert.ok(vwidth(balanced[1]) >= 8, '尾行应均衡，不出现孤字：' + JSON.stringify(balanced));
  assert.ok(balanced[1].startsWith('为什么'), '应优先在语义从句起点「为什么」前切分：' + JSON.stringify(balanced));

  // 开引号不孤悬行尾
  const quoted = breakLine('工程团队提出了一种新方法叫做「分页显存管理机制」很有效。', 16, 2);
  for (let i = 0; i < quoted.length - 1; i++) {
    assert.ok(!/[「『“‘（(【《]$/.test(quoted[i]), '开引号不能悬在行尾：' + JSON.stringify(quoted));
  }

  // Node 与浏览器端逐例一致
  for (const text of [
    '今天我们要拆解大模型推理为什么离不开显存分页。',
    '工程团队提出了一种新方法叫做「分页显存管理机制」很有效。',
    '官方用 16GB 显存的 RTX 5070 Ti 跑出了 167GB 模型。',
    '每月 $20 的订阅费到底包含多少真实额度？',
  ]) {
    for (const w of [14, 18, 24]) {
      const nodeLines = breakLine(text, w);
      const browserLines = Array.from(ctx.subtitleBreaker(w)(text));
      assert.deepEqual(browserLines, nodeLines);
      assert.equal(nodeLines.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
    }
  }
});

test('tts-text：保留英文词间空格防读坏，同时折叠中文空白并口播化符号、货币与单位', () => {
  assert.equal(normalizeTtsText('甲 句。'), '甲句。');
  assert.equal(normalizeTtsText('甲\t句。'), '甲句。');
  assert.equal(normalizeTtsText('Black Forest Labs 发布了 FLUX 3.1。'), 'Black Forest Labs发布了FLUX 3.1。');
  assert.equal(normalizeTtsText('用 Claude Code 跑 30%–50% 的测试'), '用Claude Code跑30%到50%的测试');
  assert.equal(normalizeTtsText('$20/月，延迟 ≤ 12ms，60fps，3nm，16:9'), '20美元每月，延迟小于等于12毫秒，60帧每秒，3纳米，16比9');
  assert.equal(normalizeTtsText('把 **重点**、`code` 和 [官网](https://a.test) 读干净'), '把重点、code和官网读干净');
  assert.equal(normalizeTtsText('CO2 降了 2.5×，耗电 100kWh，电池 5000mAh'), '二氧化碳降了2.5倍，耗电100千瓦时，电池5000毫安时');
});

test('humanize-check：拦截 Markdown 泄漏、现代软 AI 复读套话、句首雷同与标点瑕疵', () => {
  const dirty = [
    '# AI 晚报样本',
    '',
    '## S1 · 软套话与格式泄漏',
    '1. 今天来看几条**非常值得关注**的消息。',
    '2. 详细资料见 https://example.com/report 里的说明。',
    '3. 其中最值得关注的是这项技术,确实有意思的是它很省钱。',
    '4. 当然，这个结果还不能直接外推。。',
    '5. 当然，它的硬件门槛依然很高。',
    '6. 当然，我们还需要等待独立测试。',
    '7. 无论如何，这条路线依然值得关注。',
  ].join('\n');
  const res = analyzeHumanizeText(dirty);
  assert.equal(res.ok, false);
  const kinds = new Set(res.findings.map(f => f.kind));
  assert.ok(kinds.has('markdown-leak'), '应拦截 **星号** 与裸 URL 泄漏');
  assert.ok(kinds.has('ai-filler-saturation'), '应拦截「值得关注」高频复读');
  assert.ok(kinds.has('repetitive-opener'), '应拦截连续「当然，」句首雷同');
  assert.ok(kinds.has('punctuation-hygiene'), '应拦截中英混用半角逗号与叠句号');
});

test('script-craft：检测术语大小写不统一、片尾空泛收束与无数字模糊量词，并遵守上限', () => {
  const md = [
    '# 大模型推理拆解',
    '## S1 · 开场',
    '← 依赖：无',
    '1. 同样 8 张显卡，为什么 vLLM 能多扛 3 倍并发？',
    '2. 我们把显存分配拆开看。',
    '3. 关键差在内存块怎么切。',
    '4. 传统做法会白白浪费一大半显存。',
    '5. 换成 vllm 分页之后，碎片明显变少。',
    '6. 这就拉开了成本差距。',
    '',
    '## S2 · 抽象收尾',
    '← 依赖：S1',
    '1. 这种架构让整体效率大幅提升。',
    '2. 同时把部署成本显著降低。',
    '3. 这对整个行业来说意义不小。',
    '4. 让我们拭目以待，这项技术未来可期。',
  ].join('\n');
  const res = analyzeScriptCraftText(md, { topic: '大模型推理拆解' });
  const kinds = new Set(res.p1.map(x => x.kind));
  assert.ok(kinds.has('term-inconsistency'), '应检出 vLLM / vllm 大小写混写');
  assert.ok(kinds.has('weak-ending'), '应检出「拭目以待/未来可期」片尾空话');
  assert.ok(kinds.has('vague-quantifier'), '应检出无数字支撑的「大幅提升/显著降低」');
  assert.ok(res.p1.length <= 4, '防死循环：P1 仍受最多 4 条上限约束');
});

test('script-check：单次读盘输出 5 维质量画像且不破坏既有结构', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-sc-score-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'PROJECT.json'), JSON.stringify({ name: '缓存机制', createdAt: new Date(CRAFT_EPOCH + 1000).toISOString() }));
  fs.writeFileSync(path.join(dir, '方案.md'), '## 受众基线\n已经知道：显卡、内存\n');
  fs.writeFileSync(path.join(dir, '脚本.md'), [
    '# 缓存机制',
    '## S1 · 开场',
    '← 依赖：无',
    '1. 一张 16GB 显卡，怎么跑动 167GB 模型？',
    '2. 秘诀不在压缩权重。',
    '3. 在于按块搬运你此刻真用到的参数。',
  ].join('\n'));
  const res = runScriptCheck(dir);
  assert.equal(res.ok, true);
  assert.ok(res.qualityScore && res.qualityScore.total >= 80 && res.qualityScore.total <= 100);
  const formatted = formatScriptCheck(res);
  assert.match(formatted, /质量画像（确定性参考，非通过门槛）：总分 \d+\/100/);
});

test('publish checkPublish：输出非阻断传播质量警告且保持合法文案 ok=true', () => {
  const md = [
    '## 标题',
    '震惊！这是一条故意写到超过三十个字用来测试移动端信息流被截断风险的标题',
    '',
    '## 简介',
    '本期视频我们来看看推理框架是怎么回事。',
    '',
    '## 置顶评论',
    '欢迎留言讨论你的部署经验。',
    '',
    '## 标签',
    '- vLLM',
    '- vllm',
    '- 推理优化',
    '',
    '## 封面文案',
    '角标：AI拆解',
    '主：**为什么**要给显存分页这件很长的事情拆开讲',
    '副：显存分页 · 连续批处理',
    '',
    '## 发布前检查清单',
    '- [ ] 人工核对成片',
  ].join('\n');
  const res = checkPublish(md);
  assert.equal(res.ok, true, '质量预警不得阻塞原本合法的发布包');
  const codes = new Set(res.warnings.map(w => w.code));
  assert.ok(codes.has('title-long'));
  assert.ok(codes.has('title-clickbait'));
  assert.ok(codes.has('desc-weak-opening'));
  assert.ok(codes.has('cover-long'));
  assert.ok(codes.has('cover-weak-bold'));
  assert.ok(codes.has('tags-duplicate'));
});

test('cover：无标点超长单行封面主标题在语义边界均衡拆行', () => {
  const res = formatCoverTitle('十美元套餐背后藏着倍率账本');
  assert.equal(res.plain.split('\n').length, 2, '13 字无标点长标题应自动拆成两行：' + JSON.stringify(res.plain));
  assert.equal(res.plain.replace(/\n/g, ''), '十美元套餐背后藏着倍率账本');
});

test('claims：预编译正则连续多次调用稳定无 lastIndex 残留', () => {
  const md = '## S1\n1. 延迟降了 30 到 50%，耗时 12 毫秒。\n';
  const a = extractNumbers(md);
  const b = extractNumbers(md);
  assert.deepEqual(a, b);
  assert.equal(a.length, 2);
});
