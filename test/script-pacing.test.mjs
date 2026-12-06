import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeScriptPacing, report } from '../lib/script-pacing.mjs';

function makeProject(t, script, timing = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-script-pacing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '脚本.md'), script, 'utf8');
  if (timing) fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify(timing), 'utf8');
  return dir;
}

test('analyzeScriptPacing：正常短场短句无风险提示', t => {
  const dir = makeProject(t, `# 示例\n\n## S1 · 开场\n1. 先看一个具体问题。\n2. 为什么每步都对，连起来却会崩。\n\n## S2 · 展开\n1. 拆开看每一步的依赖。\n2. 前一步出错就会传到后面。\n`);
  const res = analyzeScriptPacing(dir);
  assert.equal(res.ok, true);
  assert.equal(res.sceneCount, 2);
  assert.equal(res.findings.length, 0);
  assert.match(report(res), /未发现超长单场/);
});

test('analyzeScriptPacing：准确标出开场超长句、超长单场与过长句级锚点', t => {
  const longLine = '这是一个故意写得很长很长用来测试开场听觉负担和句级字幕锚点错位风险的超长口播句子而且中间完全没有拆句。';
  const dir = makeProject(t, `# 示例\n\n## S1 · 开场\n1. ${longLine}\n\n## S2 · 超长场\n1. ${longLine}\n2. 短句补充。\n`, {
    measurement: { speed: 1.25 },
    scenes: [[0, 12], [12, 68]],
  });
  const res = analyzeScriptPacing(dir);
  assert.equal(res.ok, false);
  assert.equal(res.measured, true);
  assert.ok(res.findings.some(f => f.kind === 'opening-long-line' && f.scene === 1));
  assert.ok(res.findings.some(f => f.kind === 'long-scene' && f.scene === 2));
  assert.ok(res.findings.some(f => f.kind === 'long-cue-line' && f.scene === 2));
  assert.match(report(res), /实测/);
});

test('analyzeScriptPacing：长片切出过多微场时提示合并，正常 8 场不误报', t => {
  const manyMicro = ['# 碎片化脚本', ''];
  for (let i = 1; i <= 14; i++) {
    manyMicro.push(`## S${i} · 片段${i}`);
    manyMicro.push('1. 第一句很短。');
    manyMicro.push('2. 第二句也很短。');
    manyMicro.push('3. 第三句收尾。');
    manyMicro.push('');
  }
  const dir1 = makeProject(t, manyMicro.join('\n'));
  const res1 = analyzeScriptPacing(dir1);
  assert.equal(res1.ok, false);
  assert.ok(res1.findings.some(f => f.kind === 'micro-scenes'));

  const normal = ['# 正常八场', ''];
  for (let i = 1; i <= 8; i++) {
    normal.push(`## S${i} · 段落${i}`);
    normal.push('1. 先把当前这一步的背景说清楚，让观众跟上。');
    normal.push('2. 接着交代中间发生了什么具体变化。');
    normal.push('3. 再用一个小例子说明它为什么管用。');
    normal.push('4. 最后把结论自然过渡到下一场。');
    normal.push('');
  }
  const dir2 = makeProject(t, normal.join('\n'));
  const res2 = analyzeScriptPacing(dir2);
  assert.equal(res2.ok, true);
  assert.equal(res2.findings.some(f => f.kind === 'micro-scenes'), false);
});
