#!/usr/bin/env node
/* 测试运行器：每轮使用独立临时根目录，结束后只清理本轮创建的目录。
 * 不批量扫描或删除历史 vh-* 目录；不使用 shell 拼接，避免误删用户文件。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PREFIX = 'vh-test-run-';
const MARKER = '.vh-test-run.json';

const realOrNull = dir => { try { return fs.realpathSync(dir); } catch { return null; } };

export function createTestRoot(base = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(base, PREFIX));
  const file = path.join(root, MARKER);
  fs.writeFileSync(file, JSON.stringify({ version: 1, pid: process.pid, createdAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
  return root;
}

/* 只接受“系统临时目录下一层、带本轮标记”的目录；符号链接、根目录、用户目录一律拒绝。 */
export function cleanupTestRoot(root, base = os.tmpdir()) {
  try { if (fs.lstatSync(root).isSymbolicLink()) return false; } catch { return false; }
  const resolved = realOrNull(root), parent = realOrNull(base);
  if (!resolved || !parent || path.dirname(resolved) !== parent || !path.basename(resolved).startsWith(PREFIX)) return false;
  let marker;
  try { marker = JSON.parse(fs.readFileSync(path.join(resolved, MARKER), 'utf8')); } catch { return false; }
  if (marker?.version !== 1 || (marker.pid != null && marker.pid !== process.pid)) return false;
  try { fs.rmSync(resolved, { recursive: true, force: true }); return !fs.existsSync(resolved); } catch { return false; }
}

export function testFiles(root = ROOT) {
  return fs.readdirSync(path.join(root, 'test'))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => path.join(root, 'test', name));
}

/* 默认并发：≥8 核用 4（10 核机器实测 333s→223s，通过/失败集合不变），否则保持保守的 2。
 * 仍不按 CPU 总数取值：许多套件会启动 Chromium/ffmpeg 进程树。可用 VH_TEST_CONCURRENCY 覆盖。 */
export function defaultConcurrency(cpus = os.availableParallelism?.() ?? os.cpus().length) {
  return cpus >= 8 ? 4 : 2;
}

const HEAVY_TEST_RE = /\b(?:playwright|launchBrowser|openMeasurementPage|openPreviewPage|measureContrast|measureLayout|runVisualFastGuard|reviewSubtitles|createServer|startServer|ffmpeg|ffprobe|vh\.mjs)\b/;

export function partitionTestFiles(files) {
  const fast = [], heavy = [];
  for (const file of files) {
    let src = '';
    try { src = fs.readFileSync(file, 'utf8'); } catch {}
    if (HEAVY_TEST_RE.test(src)) heavy.push(file);
    else fast.push(file);
  }
  return { fast, heavy };
}

export function runTests(options = {}) {
  const { files = testFiles(), base = os.tmpdir(), stdio = 'inherit', env = process.env, onRoot,
    concurrency = Number(env.VH_TEST_CONCURRENCY || defaultConcurrency()) } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('VH_TEST_CONCURRENCY 必须为 1–16 的整数');
  const root = createTestRoot(base);
  onRoot?.(root);
  const childEnv = { ...env, TMPDIR: root, TMP: root, TEMP: root };
  delete childEnv.NODE_TEST_CONTEXT;
  const cpus = os.availableParallelism?.() ?? os.cpus().length;
  const explicitCap = Boolean(env.VH_TEST_CONCURRENCY) || options.concurrency !== undefined;
  const { fast, heavy } = explicitCap || files.length <= 4 ? { fast: [], heavy: files } : partitionTestFiles(files);
  const batches = [
    ...(fast.length ? [{ list: fast, cap: Math.min(16, Math.max(concurrency, cpus)) }] : []),
    ...(heavy.length ? [{ list: heavy, cap: concurrency }] : []),
  ];
  if (!batches.length) batches.push({ list: [], cap: concurrency });

  let activeChild = null, abortedSignal = null;
  const onSignal = signal => {
    abortedSignal = signal;
    try { activeChild?.kill(signal); } catch {}
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => onSignal(signal));

  const runBatch = ({ list, cap }) => new Promise(resolve => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=' + cap, ...list], {
      cwd: ROOT, stdio, env: childEnv,
    });
    activeChild = child;
    let done = false;
    const finish = (code, signal) => {
      if (done) return; done = true; activeChild = null;
      resolve({ code: code ?? 1, signal });
    };
    child.on('error', () => finish(1, null));
    child.on('exit', finish);
  });

  return (async () => {
    let code = 0, signal = null;
    try {
      for (const batch of batches) {
        if (abortedSignal) { signal = abortedSignal; code = 1; break; }
        const res = await runBatch(batch);
        if (res.signal) { signal = res.signal; code = 1; break; }
        if (res.code !== 0) code = res.code;
      }
    } finally {
      const cleaned = cleanupTestRoot(root, base);
      return { code, signal, root, cleaned };
    }
  })();
}

async function main() {
  const args = process.argv.slice(2);
  const files = args.length && !args[0].startsWith('-') ? args.map(file => path.resolve(file)) : testFiles();
  const result = await runTests({ files });
  if (!result.cleaned) console.error('⚠ 本轮测试临时目录未能清理：' + result.root);
  process.exitCode = result.signal ? 1 : result.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
