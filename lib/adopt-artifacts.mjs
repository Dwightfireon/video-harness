/* 人工认领现有成片（低耦合独立模块）：
 * 仅在用户明确确认后，对已通过媒体流、画幅与时间轴核验的 out/video.mp4 与
 * out/video-voice.mp4 补签标准 render/voice 基线，并显式标记 adopted.by = 'manual'。
 * 不绕过 artifactStatus / publish-contract 的任何校验。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  artifactStatus,
  createArtifactRecord,
  currentArtifactInputs,
  fnv1a,
  probeMedia,
} from './artifact-status.mjs';
import { parseChunks, parseSceneBodies, saveState } from './state.mjs';
import { subtitleStatus } from './subtitle-export.mjs';
import { rendererIdentity } from './renderer-upgrade.mjs';

const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.5;

export function adoptExistingArtifacts(project, { confirm = false, reason = '人工确认现有成片无误，补签基线' } = {}) {
  const status = artifactStatus(project);
  if (status.stale.scene) {
    throw new Error('当前构建输入或 scene.html 未同步，不能认领成片：' + status.stale.scene);
  }
  const renderFile = path.join(project, 'out', 'video.mp4');
  const voiceFile = path.join(project, 'out', 'video-voice.mp4');
  const renderMedia = probeMedia(renderFile);
  const voiceMedia = probeMedia(voiceFile);
  if (!renderMedia?.video) throw new Error('缺少有效的静音成片 out/video.mp4，无法认领');
  if (!voiceMedia?.video || !voiceMedia?.audio) throw new Error('缺少有效的配音成片 out/video-voice.mp4（需含视频流与音轨），无法认领');
  if (!near(renderMedia.duration, voiceMedia.duration)) {
    throw new Error(`静音成片（${renderMedia.duration.toFixed(2)}s）与配音成片（${voiceMedia.duration.toFixed(2)}s）时长不一致，无法认领`);
  }

  const expectedInputs = currentArtifactInputs(project);
  const renderArtifact = createArtifactRecord(project, 'render', { expectedInputs });
  const voiceArtifact = createArtifactRecord(project, 'voice', {
    expectedInputs,
    expectedRenderMedia: renderArtifact.media,
  });

  const summary = {
    project,
    timelineDur: expectedInputs.timelineDur,
    render: { file: 'out/video.mp4', duration: renderMedia.duration, size: renderArtifact.media.size, sha256: renderArtifact.media.sha256 },
    voice: { file: 'out/video-voice.mp4', duration: voiceMedia.duration, size: voiceArtifact.media.size, sha256: voiceArtifact.media.sha256 },
  };
  if (confirm !== true) return { ok: true, dryRun: true, ...summary };

  const at = new Date().toISOString();
  const adopted = { at, by: 'manual', reason: String(reason || '人工确认现有成片无误，补签基线').trim() };
  const sceneSrc = fs.readFileSync(path.join(project, 'scene.html'), 'utf8');
  const mark = sceneSrc.indexOf('const scenes = [];');
  let runtime = null;
  try { runtime = rendererIdentity(project); } catch {}
  const renderMetadata = {
    at,
    name: 'video',
    params: 'adopted-manual',
    adopted,
    ...(runtime?.sha256 ? { rendererHash: runtime.sha256 } : {}),
    artifact: renderArtifact,
    dur: renderMedia.duration,
    timelineDur: expectedInputs.timelineDur,
    sceneHtmlHash: fnv1a(sceneSrc),
    ranges: expectedInputs.ranges,
    shared: mark > 0 ? fnv1a(sceneSrc.slice(0, mark + 'const scenes = [];'.length)) : null,
    bodies: parseSceneBodies(sceneSrc).map(b => fnv1a(b)),
  };
  const voiceMetadata = {
    at,
    adopted,
    srt: subtitleStatus(project).ok,
    artifact: voiceArtifact,
    dur: voiceMedia.duration,
    timelineDur: expectedInputs.timelineDur,
  };
  const scenesSrc = path.join(project, 'scenes.src.js');
  saveState(project, {
    render: renderMetadata,
    voice: voiceMetadata,
    ...(fs.existsSync(scenesSrc) ? { chunksRendered: parseChunks(scenesSrc).map(c => fnv1a(c)) } : {}),
  });
  return { ok: true, dryRun: false, adopted, ...summary };
}
