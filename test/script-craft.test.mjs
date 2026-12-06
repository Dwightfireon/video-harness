import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CRAFT_EPOCH, analyzeScriptCraft, analyzeScriptCraftText, craftEnabled, restatesTopic,
} from '../lib/script-craft.mjs';

const TOPIC = '高端芯片禁运，靠什么手段真能查住走私';

const scene = (n, title, lines) => `## S${n} · ${title}\n\n← 依赖：${n === 1 ? '无' : 'S' + (n - 1)}\n\n${lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}\n`;

test('restatesTopic catches topic echoes but not concrete openings', () => {
  const topics = [TOPIC, '芯片出口管制的核查机制'];
  assert.equal(restatesTopic('芯片出口管制的核查机制，这周被直接摆上台面。', topics), true);
  assert.equal(restatesTopic('2024 年有约 25 亿美元的服务器，被转手送到了别处。', topics), false);
  assert.equal(restatesTopic('名义都是每月十美元。', ['AI 编程订阅']), false);
});

test('opening that restates the topic with no hook signal is P0, with one that has tension it is P1', () => {
  const weak = [
    '# 高端芯片禁运，靠什么手段真能查住走私',
    '**主体**：芯片出口管制的核查机制',
    scene(1, '开场', ['芯片出口管制的核查机制，这周被直接摆上台面。', '参议院银行委员会请英伟达首席执行官宣誓作证。', '他说整条供应链又大又复杂，路上有泄漏点。']),
  ].join('\n');
  const r = analyzeScriptCraftText(weak, { topic: TOPIC });
  assert.deepEqual(r.p0.map(x => x.kind), ['hook-restate']);

  const withTension = weak.replace('他说整条供应链又大又复杂，路上有泄漏点。', '禁令写得很细，为什么货还是能流进去？');
  const r2 = analyzeScriptCraftText(withTension, { topic: TOPIC });
  assert.deepEqual(r2.p0, []);
  assert.ok(r2.p1.some(x => x.kind === 'hook-restate'));
});

test('concrete opening with a number passes the hook rules entirely', () => {
  const md = [
    '# 十美元的 Go，额度是一本按倍率换算的账',
    scene(1, '开场', ['十美元一个月，最高二百二十美元的模型用量。', '官方是这么写的，但最高是有条件的。', '条件是你全月只跑那一款最省账的模型。']),
  ].join('\n');
  const r = analyzeScriptCraftText(md, { topic: '十美元的 Go' });
  assert.deepEqual(r.p0, []);
  assert.ok(!r.p1.some(x => x.kind.startsWith('hook')));
});

test('rhythm, address, register and anchor findings are merged and capped', () => {
  const long = n => `这是一句比较平稳的陈述${'啊'.repeat(n)}，里面交代了一个完整的因果关系和一个条件。`;
  const bare = n => `这一段只是在说明一个比较抽象的判断${'嗯'.repeat(n)}，没有任何具体物件。`;
  const scenes = [1, 2, 3, 4].map(n => scene(n, `场${n}`, [1, 2, 3, 4, 5, 6].map(i => (n === 1 ? long : bare)(i + n))));
  const r = analyzeScriptCraftText(['# 测试', ...scenes].join('\n'), { topic: '另一个选题' });
  const kinds = r.p1.map(x => x.kind);
  assert.ok(kinds.includes('rhythm-no-punch'));
  assert.ok(kinds.includes('scene-no-anchor'));
  assert.ok(r.p1.length <= 4);
  assert.equal(new Set(kinds).size, kinds.length, 'one merged finding per kind');

  const spoken = scenes.map(s => s).join('\n');
  const withPunch = analyzeScriptCraftText(['# 测试', spoken.replace('1. 这一段只是', '1. 就这一步。\n1. 这一段只是')].join('\n'), { topic: '别的' });
  assert.ok(withPunch.stats.punchLines >= 1);
});

test('direct address and short punch lines clear their findings', () => {
  const filler = Array.from({ length: 6 }, (_, i) => `第${i + 1}条说明里有 ${i + 10} 个具体数字，都能在来源里找到。`);
  const base = n => scene(n, `场${n}`, filler);
  const md = ['# 测试', ...[1, 2, 3, 4, 5, 6, 7].map(base)].join('\n');
  const before = analyzeScriptCraftText(md, { topic: '别的' });
  assert.ok(before.p1.some(x => x.kind === 'no-address'));
  const after = analyzeScriptCraftText(md.replace('1. 第1条', '1. 那为什么拦不住？\n1. 第1条'), { topic: '别的' });
  assert.ok(!after.p1.some(x => x.kind === 'no-address'));
});

test('gating: only new projects are checked; opt-out env and force work', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-craft-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = createdAt => fs.writeFileSync(path.join(dir, 'PROJECT.json'), JSON.stringify(createdAt ? { name: TOPIC, createdAt } : { name: TOPIC }));
  fs.writeFileSync(path.join(dir, '脚本.md'), ['# ' + TOPIC, scene(1, '开场', ['高端芯片禁运，靠什么手段真能查住走私。', '这是中间一句。', '这是最后一句。'])].join('\n'));

  write(new Date(CRAFT_EPOCH - 3600e3).toISOString());
  assert.equal(craftEnabled(dir), false);
  assert.equal(analyzeScriptCraft(dir).applied, false);
  assert.equal(analyzeScriptCraft(dir, { force: true }).applied, true);

  write();
  assert.equal(craftEnabled(dir), false, 'missing createdAt means legacy project');

  write(new Date(CRAFT_EPOCH + 3600e3).toISOString());
  assert.equal(craftEnabled(dir), true);
  assert.equal(analyzeScriptCraft(dir).p0.length, 1);

  const prev = process.env.VH_SCRIPT_CRAFT;
  process.env.VH_SCRIPT_CRAFT = '0';
  try { assert.equal(craftEnabled(dir, { force: true }), false); } finally {
    if (prev === undefined) delete process.env.VH_SCRIPT_CRAFT; else process.env.VH_SCRIPT_CRAFT = prev;
  }
});

test('script-check CLI surfaces craft findings for new projects and stays silent for legacy ones', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-craft-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '方案.md'), '## 受众基线\n已经知道：知道芯片禁运。\n不知道：怎样查走私。\n');
  fs.writeFileSync(path.join(dir, '脚本.md'), ['# ' + TOPIC, scene(1, '开场', ['高端芯片禁运，靠什么手段真能查住走私。', '这是一句普通的话。', '这是另一句普通的话。'])].join('\n'));
  const cli = fileURLToPath(new URL('../vh.mjs', import.meta.url));
  const run = createdAt => {
    fs.writeFileSync(path.join(dir, 'PROJECT.json'), JSON.stringify({ name: TOPIC, createdAt }));
    const result = spawnSync(process.execPath, [cli, 'script-check', '--dir', dir, '--json', '--strict'], { encoding: 'utf8' });
    assert.ifError(result.error);
    return { status: result.status, report: JSON.parse(result.stdout) };
  };

  const legacy = run('2026-11-01T00:00:00Z');
  assert.ok(!legacy.report.p0.some(x => x.source === 'craft'));

  const fresh = run(new Date(CRAFT_EPOCH + 60e3).toISOString());
  assert.equal(fresh.status, 1);
  assert.ok(fresh.report.p0.some(x => x.source === 'craft' && x.kind === 'hook-restate'));
});
