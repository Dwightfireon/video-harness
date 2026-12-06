import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyzeSceneSync, checkProjectSceneSync } from '../lib/scene-sync.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('legacy scenes without @scene tags and valid sceneCue/static scenes produce zero false positives', () => {
  const script = [
    '## S1 · 开场',
    '1. 第一句。',
    '2. 第二句。',
    '3. 第三句。',
    '## S2 · 展开（长场，用 sceneCue）',
    '1. 第一句。',
    '2. 第二句。',
    '3. 第三句。',
    '4. 第四句。',
    '5. 第五句。',
    '6. 第六句。',
    '## S3 · 静态断言（长场，仅开场入场）',
    '1. 第一句。',
    '2. 第二句。',
    '3. 第三句。',
    '4. 第四句。',
    '5. 第五句。',
  ].join('\n');

  const scenes = [
    `// @layout 标题\nroot => ({ render(t) { enter(a, t, .2); enter(b, t, 2.5); } })`,
    `//---\n// @scene S2\nroot => {\n  const c2 = VH_FILM.sceneCue(root, 2);\n  // 注释里的 VH_FILM.cue(SUBS, '示例') 不应误报\n  const tip = "不要用 VH_FILM.cue(SUBS, 'x')";\n  return { render(t) { enter(a, t, c2); } };\n}`,
    `//---\n// @scene S3\nroot => ({ render(t) { enter(title, t, .15); enter(sub, t, .8); } })`,
  ].join('\n');

  const res = analyzeSceneSync(script, scenes);
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.checkedScenes, 3);
});

test('catches shifted or duplicated @scene tags even when total chunk count matches script', () => {
  const script = [
    '## S1 · 第一场',
    '1. 句子一。',
    '## S2 · 第二场',
    '1. 句子二。',
    '## S3 · 第三场',
    '1. 句子三。',
  ].join('\n');

  const shifted = [
    '// @scene S1\nroot => ({ render(){} })',
    '//---\n// @scene S3\nroot => ({ render(){} })',
    '//---\n// @scene S3\nroot => ({ render(){} })',
  ].join('\n');

  const res = analyzeSceneSync(script, shifted);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.kind === 'scene-tag-mismatch' && e.scene === 2));
  assert.ok(res.errors.some(e => e.kind === 'scene-tag-duplicate' && e.scene === 3));
});

test('blocks global VH_FILM.cue(...) inside scenes while allowing VH_FILM.sceneCue(...)', () => {
  const script = '## S1 · 测试\n1. 第一句。\n2. 第二句。\n';
  const bad = `// @scene S1\nroot => {\n  const t1 = VH_FILM.cue(SUBS, '第二句');\n  return { render(t) { enter(a, t, t1); } };\n}`;
  const res = analyzeSceneSync(script, bad);
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].kind, 'global-cue-in-scene');
});

test('warns on long scenes (>=5 lines) with multiple hardcoded >1.5s triggers and no sceneCue', () => {
  const script = [
    '## S1 · 长场手填秒数',
    '1. 一。',
    '2. 二。',
    '3. 三。',
    '4. 四。',
    '5. 五。',
  ].join('\n');
  const scenes = `// @scene S1\nroot => ({ render(t) {\n  enter(a, t, 2.4);\n  enter(b, t, 6.8);\n  const p = P(t, 12.0, .6);\n} })`;
  const res = analyzeSceneSync(script, scenes);
  assert.equal(res.ok, true, 'warning should not hard-block static/draft builds');
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].kind, 'hardcoded-long-scene-timing');
  assert.deepEqual(res.warnings[0].triggers, [2.4, 6.8, 12]);
});

test('vh build CLI fails fast before invoking gen.mjs when scene sync hard errors exist', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-scene-sync-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'PROJECT.json'), '{}');
  fs.writeFileSync(path.join(dir, '脚本.md'), '## S1 · 一\n1. 一。\n## S2 · 二\n1. 二。\n');
  fs.writeFileSync(path.join(dir, 'scenes.src.js'), '// @scene S1\nroot => ({})\n//---\n// @scene S9\nroot => ({})\n');
  fs.writeFileSync(path.join(dir, 'gen.mjs'), 'throw new Error("should not reach gen.mjs");');

  const run = spawnSync(process.execPath, [path.join(REPO, 'vh.mjs'), 'build', '--dir', dir], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr + run.stdout, /声画同步静态校验未通过/);
  assert.match(run.stderr + run.stdout, /@scene S9/);
  assert.doesNotMatch(run.stderr + run.stdout, /should not reach gen\.mjs/);
});

test('opencode vh-builder denies direct gen/render/voice scripts', () => {
  const builder = fs.readFileSync(path.join(REPO, '.opencode/agents/vh-builder.md'), 'utf8');
  for (const resource of ['"node *gen.mjs*"', '"node *render.mjs*"', '"python*voice-kokoro.py*"']) {
    assert.ok(builder.includes(`resource: ${resource}`), `missing deny rule for ${resource}`);
  }
});

test('40-scene long video sync analysis completes in under 50ms', () => {
  const scriptParts = [];
  const sceneParts = [];
  for (let i = 1; i <= 40; i++) {
    scriptParts.push(`## S${i} · 场景 ${i}`);
    for (let j = 1; j <= 8; j++) scriptParts.push(`${j}. 第 ${i} 场第 ${j} 句旁白。`);
    sceneParts.push(`// @scene S${i}\nroot => {\n  const c = n => VH_FILM.sceneCue(root, n);\n  return { render(t) { enter(a, t, c(2)); enter(b, t, c(5)); } };\n}`);
  }
  const t0 = performance.now();
  const res = analyzeSceneSync(scriptParts.join('\n'), sceneParts.join('\n//---\n'));
  const elapsedMs = performance.now() - t0;
  assert.equal(res.ok, true);
  assert.equal(res.checkedScenes, 40);
  assert.equal(res.warnings.length, 0);
  assert.ok(elapsedMs < 50, `expected <50ms, got ${elapsedMs.toFixed(2)}ms`);
});

test('checkProjectSceneSync is safe when project lacks 脚本.md or scenes.src.js', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-scene-sync-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const res = checkProjectSceneSync(dir);
  assert.equal(res.ok, true);
  assert.equal(res.checkedScenes, 0);
});
