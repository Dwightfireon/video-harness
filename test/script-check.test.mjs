import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('script-check strict catches missing scene dependencies and oversized narration', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-script-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'PROJECT.json'), '{}');
  fs.writeFileSync(path.join(dir, '方案.md'), '## 受众基线\n已经知道：会剪视频。\n不知道：这个工具怎样检查字幕。\n');
  const script = path.join(dir, '脚本.md');
  const longLine = '同一段视频有时会经过多轮核对，假如只修改一个画面，就应该先确认旁白和字幕是否一致，再决定哪些操作可以省下来。';
  const run = (...flags) => {
    const cli = fileURLToPath(new URL('../vh.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'script-check', '--dir', dir, '--json', ...flags], {
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    return { status: result.status, report: JSON.parse(result.stdout) };
  };

  fs.writeFileSync(script, `## S1 · 核对字幕\n1. ${longLine}\n`);
  const draft = run();
  const strict = run('--strict');
  assert.equal(draft.status, 0);
  assert.equal(strict.status, 1);
  assert.deepEqual(strict.report.p0, draft.report.p0);
  assert.ok(strict.report.p0.some(item => item.kind === 'subtitle-wall'));
  assert.ok(strict.report.p0.some(item => item.msg.includes('缺「← 依赖：…」行')));

  const revised = dependency => `## S1 · 核对字幕\n← 依赖：${dependency}\n1. 改完画面，再核对字幕有没有少字。\n\n## 数字与来源\n1. ${longLine}\n`;
  fs.writeFileSync(script, revised('先交代观众会剪视频'));
  const wrongOpening = run('--strict');
  assert.equal(wrongOpening.status, 1);
  assert.ok(wrongOpening.report.p0.some(item => item.msg.includes('开场，依赖必须写「无」')));

  fs.writeFileSync(script, revised('无'));
  const fixed = run('--strict');
  assert.equal(fixed.status, 0);
  assert.deepEqual(fixed.report.p0, []);
  assert.equal(fixed.report.stats.scenes, 1);
});
