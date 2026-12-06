import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/* 双击入口（打开工作台 / 关闭工作台）是本机便利脚本，不进仓库。
 *
 * 克隆仓库后根目录没有这些文件属于正常情况，因此这里的所有校验都在“本机存在时才跑”。
 * 保留它们的目的：本机改了启动器时能发现写坏的脚本。
 *
 * 真实事故：本机另一个 Electron 应用也叫 Electron，按应用名或裸脚本名清理会误关
 * 别人的窗口。所以这里既校验入口数量，也校验没有偷偷引入按名字杀进程的写法。 */
const root = path.resolve(import.meta.dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
/* 注释里会解释“不要用应用名脚本”，只检查实际命令行。 */
const commands = text => text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');

const launchers = () => fs.readdirSync(root).filter(name => name.endsWith('.command')).sort();

test('根目录只保留两个双击入口', t => {
  const found = launchers();
  if (!found.length) return t.skip('未提供双击入口（启动器不进仓库）');
  assert.deepEqual(found, ['关闭工作台.command', '打开工作台.command']);
});

test('打开工作台：启动 preview、脱离父进程、开浏览器，不按名字杀进程', t => {
  if (!launchers().includes('打开工作台.command')) return t.skip('未提供打开工作台.command');
  const open = commands(read('打开工作台.command'));
  assert.match(open, /vh\.mjs/);
  assert.match(open, /preview/);
  // detached：否则父命令结束会被一起回收，表现为“刚打开就关掉了”。
  assert.match(open, /detached:\s*true/);
  assert.match(open, /unref\(\)/);
  assert.doesNotMatch(open, /osascript|tell application/);
  assert.doesNotMatch(open, /pkill|killall/);
});

test('关闭工作台：走 vh.mjs stop，不直接按进程名杀', t => {
  if (!launchers().includes('关闭工作台.command')) return t.skip('未提供关闭工作台.command');
  const close = commands(read('关闭工作台.command'));
  assert.match(close, /vh\.mjs"?\s+stop/);
  assert.doesNotMatch(close, /osascript|tell application/);
  assert.doesNotMatch(close, /killall|pkill -f Electron/);
});

test('启动脚本通过 bash 语法检查', t => {
  const found = launchers();
  if (!found.length) return t.skip('未提供双击入口（启动器不进仓库）');
  for (const name of found) {
    const result = spawnSync('bash', ['-n', path.join(root, name)], { encoding: 'utf8' });
    assert.equal(result.status, 0, name + '：' + (result.stderr || ''));
  }
});
