import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { adoptExistingArtifacts } from '../lib/adopt-artifacts.mjs';
import { artifactStatus, currentArtifactInputs } from '../lib/artifact-status.mjs';
import { saveState } from '../lib/state.mjs';
import { inspectableHtml } from './helpers/inspectable-html.mjs';

function makeProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-adopt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const subs = [{ s: 0.2, e: 1.8, t: '测试字幕。' }];
  const sceneHtml = inspectableHtml(`const ORIENT = 'landscape'; const SUBS = ${JSON.stringify(subs)}; const scenes = []; addScene(0,2,root=>({})); const DURATION = 2;`);
  fs.writeFileSync(path.join(dir, 'PROJECT.json'), JSON.stringify({ deliveryTarget: 'video' }));
  fs.writeFileSync(path.join(dir, '脚本.md'), '## S1\n1. 测试字幕。\n');
  fs.writeFileSync(path.join(dir, 'scenes.src.js'), 'root=>({render(t){}})');
  fs.writeFileSync(path.join(dir, 'engine.tpl.html'), "const ORIENT = 'landscape';");
  fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify({ dur: 2, scenes: [[0, 2]], subs }));
  fs.writeFileSync(path.join(dir, 'scene.html'), sceneHtml);
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  const inputs = currentArtifactInputs(dir);
  saveState(dir, {
    genStamp: {
      scriptHash: inputs.sourceHashes['脚本.md'],
      scenesHash: inputs.sourceHashes['scenes.src.js'],
      sourceHashes: inputs.sourceHashes,
      at: new Date().toISOString(),
    },
  });
  return dir;
}

function makeMedia(dir, { videoDur = 2, voiceDur = 2 } = {}) {
  const v = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=black:s=1920x1080:r=30:d=${videoDur}`, '-pix_fmt', 'yuv420p', path.join(dir, 'out/video.mp4')], { encoding: 'utf8' });
  if (v.status !== 0) return false;
  const av = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=black:s=1920x1080:r=30:d=${voiceDur}`, '-f', 'lavfi', '-i', `anullsrc=r=44100:cl=stereo:d=${voiceDur}`, '-shortest', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(dir, 'out/video-voice.mp4')], { encoding: 'utf8' });
  return av.status === 0;
}

test('adoptExistingArtifacts：默认只读预检；人工确认后登记标准基线且通过 artifactStatus；时长不符时拒绝', t => {
  const dir = makeProject(t);
  if (!makeMedia(dir)) return t.skip('需要 ffmpeg 生成测试媒体');

  // 登记前：因缺少渲染基线处于 stale
  assert.equal(artifactStatus(dir).deliverable.stale, true);

  // 未 confirm：只做预检，不写基线
  const dry = adoptExistingArtifacts(dir, { confirm: false });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(artifactStatus(dir).deliverable.stale, true);

  // 显式 confirm：补签 render/voice 基线，且标注 adopted.by = manual
  const done = adoptExistingArtifacts(dir, { confirm: true, reason: '测试人工确认' });
  assert.equal(done.ok, true);
  assert.equal(done.dryRun, false);
  assert.equal(done.adopted.by, 'manual');
  assert.equal(artifactStatus(dir).deliverable.stale, false);

  // 时长不符时拒绝认领
  assert.ok(makeMedia(dir, { videoDur: 2, voiceDur: 5 }));
  assert.throws(() => adoptExistingArtifacts(dir, { confirm: true }), /时长不一致|不是这一版/);
});
