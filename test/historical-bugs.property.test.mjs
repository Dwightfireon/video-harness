/* Property-Based Regression Suite:
 * 1) Historical bugs (BUG-01..BUG-47) turned into shrinking property tests.
 * 2) All 18 fixed counterexample groups (CE-03..CE-24) enforced as permanent
 *    universally quantified regressions.
 * Zero external APIs, zero Chromium; runs deterministically in Node in < 1 second. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { arb, forAll } from './helpers/pbt.mjs';

import { breakLine } from '../lib/subtitle.mjs';
import { subtitleData, srtText } from '../lib/subtitle-export.mjs';
import { parseScript, parseSceneRanges, parseSceneBodies } from '../lib/state.mjs';
import { normalizeScriptMetadataText, scriptNumberingIssue } from '../lib/script-metadata.mjs';
import { maskJS } from '../lib/js-mask.mjs';
import { analyzeSceneSync } from '../lib/scene-sync.mjs';
import { formatCoverTitle } from '../lib/cover.mjs';
import { layoutFindings, textOverlaps, settledTimes, layoutTimes } from '../lib/layout-geometry.mjs';
import { luminance, contrastRatio, composite } from '../lib/contrast-rendered.mjs';
import { evaluateArtifactStatus, SOURCE_NAMES, metadataSignature } from '../lib/artifact-status.mjs';
import { cueInScene } from '../lib/film.mjs';
import { playbackTime, playbackRate } from '../www/playback-clock.mjs';
import { frameIsComplete, dedupeFrames, framesDigest } from '../lib/frame-dedupe.mjs';
import { keyFingerprint } from '../lib/provider-settings.mjs';
import { automationPolicy, webAutomationPolicy } from '../lib/automation.mjs';
import { nextReadOnlyScope, isDiscussionOnly, isExplicitMutation, isPureContinuation } from '../lib/change-contract.mjs';
import { isReviewRequest } from '../lib/review-request.mjs';
import { recoveredAfterError, classifyEventError, describeEvent } from '../lib/runners/opencode.mjs';
import { taskNotices } from '../www/task-notices.mjs';
import { deriveStatus, dispatchedToday } from '../lib/schedule.mjs';
import { withinWindow, shouldBuild, shouldPublish } from '../lib/timing-plan.mjs';
import { classifyPublishError, checkBeforePublish, recordAttempt } from '../lib/publish-guard.mjs';
import { audienceIssues, AUDIENCE_FIELDS } from '../lib/publish-audience.mjs';
import { doiUrl, normalizeUrl, arxivUrl, urlIdentity } from '../lib/url-identity.mjs';
import { mergeIntoDescription, missingReferences } from '../lib/reference-format.mjs';
import { flattenPartitions } from '../desk/partitions.mjs';
import { pickCookies } from '../desk/bili.mjs';
import { mergeLoginCookies } from '../desk/login.mjs';
import { verifyMarketingStatement } from '../desk/promotion.mjs';
import { buildPayload, normalizeForm } from '../desk/publish-contract.mjs';
import { parsePublish, checkPublish, publishWriteRefusal } from '../lib/publish.mjs';
import { splitTags } from '../lib/tags.mjs';
import { researchPack } from '../lib/research-pack.mjs';
import { sourceIdentity, duplicateOf, hasConceptOverlap } from '../lib/topic-dedup.mjs';
import { resolveContentProfile } from '../lib/content-profile.mjs';
import { parseCandidates } from '../lib/discovery.mjs';
import { discoveryWindow, assessDiscoveryCandidate } from '../lib/discovery-evidence.mjs';
import { hostError, originError } from '../lib/http-security.mjs';
import { publicParts, byteRange } from '../lib/public-files.mjs';
import { acquireProductionLock, readProductionLock, PRODUCTION_LOCK_TOKEN_ENV, PRODUCTION_LOCK_PROJECT_ENV } from '../lib/production-lock.mjs';
import { markerMatchesTask } from '../lib/process-lifecycle.mjs';
import { timingObservation } from '../lib/timing-observation.mjs';
import { sharedFingerprint } from '../lib/render-cache.mjs';
import { durationWriteRefusal, durationMeasurementRequired, initializeDurationLimit } from '../lib/duration-limit.mjs';
import { formatWriteRefusal, selectVideoFormat } from '../lib/video-format.mjs';
import { renderSettings, renderRequestError } from '../lib/render-budget.mjs';
import { macMemoryAllowance } from '../lib/macos-memory.mjs';
import { trashCacheBytes } from '../lib/disk-hygiene.mjs';
import { readCheckpoint } from '../lib/checkpoint.mjs';
import { createQueueRunner } from '../lib/queue-runner.mjs';
import { createTestRoot, cleanupTestRoot } from '../scripts/test.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(HERE, '..');

function withTmp(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/* =========================================================================
 * GROUP 1: Subtitles, Script Parsing, Metadata, Scene Sync, Cover
 * ========================================================================= */

test('BUG-01 property: breakLine is lossless, preserves word atomicity & typography, matches fx-block', () => {
  const fxSrc = fs.readFileSync(path.join(ROOT, 'assets', 'fx-block.html'), 'utf8');
  const start = fxSrc.indexOf('function subtitleBreaker(maxW) {');
  const end = fxSrc.indexOf('window.VH_UI = Object.assign', start);
  const sandbox = {};
  vm.runInNewContext(fxSrc.slice(start, end) + '\nthis.subtitleBreaker = subtitleBreaker;', sandbox);
  const browserBreaker = sandbox.subtitleBreaker;

  const tokenGen = arb.choose(
    arb.cjk(1, 5),
    arb.asciiWord(2, 8),
    arb.oneOf('，', '。', '！', '？', '、', '：', ' ', '「', '」', '（', '）', '——', '42%', '3.14ms'),
  );
  const gen = arb.record({
    tokens: arb.array(tokenGen, 1, 18),
    maxW: arb.int(8, 28),
    maxLines: arb.int(1, 4),
  });

  forAll(gen, ({ tokens, maxW, maxLines }) => {
    const text = tokens.join('');
    const lines = breakLine(text, maxW, maxLines);
    const norm = s => s.replace(/\s+/g, '');
    assert.equal(norm(lines.join('')), norm(text), 'must never drop characters');
    for (let i = 1; i < lines.length; i++) {
      assert.ok(!/^[，。、；：！？]/.test(lines[i]), `orphan closing punct at line ${i}: ${lines[i]}`);
    }
    const browserLines = Array.from(browserBreaker(maxW)(text));
    assert.deepEqual(lines, browserLines, 'Node breakLine and fx-block subtitleBreaker must agree');
  }, { runs: 150, label: 'BUG-01-subtitle' });

  forAll(arb.oneOf(0, -1, -18, NaN, Infinity, -Infinity), badW => {
    assert.throws(() => breakLine('测试字幕', badW));
  }, { runs: 20, label: 'BUG-01-domain' });
});

test('BUG-03 property: parseScript never leaks numbered lines under non-scene ## appendix headings', () => {
  const gen = arb.record({
    nScenes: arb.int(1, 5),
    linesPerScene: arb.int(1, 4),
    appendixLines: arb.array(arb.cjk(4, 12), 1, 6),
    appendixTitle: arb.oneOf('数字与来源', '附录', '参考资料', '审核备注', 'Sources'),
  });
  forAll(gen, ({ nScenes, linesPerScene, appendixLines, appendixTitle }) => {
    const baseParts = [];
    for (let s = 1; s <= nScenes; s++) {
      baseParts.push(`## S${s} · 场次${s}`);
      for (let l = 1; l <= linesPerScene; l++) baseParts.push(`${l}. 第${s}场第${l}句旁白内容。`);
    }
    const baseMd = baseParts.join('\n');
    const appendix = `\n\n## ${appendixTitle}\n` + appendixLines.map((t, i) => `${i + 1}. ${t}`).join('\n');
    assert.deepEqual(parseScript(baseMd + appendix), parseScript(baseMd));
  }, { runs: 80, label: 'BUG-03-appendix' });
});

test('BUG-04 property: normalizeScriptMetadataText is idempotent, preserves scenes/fences/BOM/CRLF, never invents', () => {
  const gen = arb.record({
    bom: arb.bool(),
    crlf: arb.bool(),
    style: arb.oneOf('**主体**：', '**主体：** ', '- **主体**：', '主体：', '无主体'),
    subject: arb.cjk(2, 8),
    sceneBody: arb.cjk(6, 20),
    fenced: arb.cjk(3, 10),
  });
  forAll(gen, ({ bom, crlf, style, subject, sceneBody, fenced }) => {
    const eol = crlf ? '\r\n' : '\n';
    const header = style === '无主体' ? `# 标题${eol}普通说明` : `# 标题${eol}${style}${subject}`;
    const tail = `${eol}\`\`\`md${eol}**主体**：${fenced}${eol}\`\`\`${eol}## S1 · 开场${eol}1. ${sceneBody}${eol}`;
    const src = (bom ? '\ufeff' : '') + header + tail;
    const once = normalizeScriptMetadataText(src);
    const twice = normalizeScriptMetadataText(once);
    assert.equal(twice, once, 'must be idempotent');
    if (bom) assert.ok(once.startsWith('\ufeff'), 'BOM preserved');
    if (crlf) assert.ok(!/(?<!\r)\n/.test(once), 'CRLF preserved');
    const sceneIdxOrig = src.indexOf('## S1');
    const sceneIdxNew = once.indexOf('## S1');
    assert.equal(once.slice(sceneIdxNew), src.slice(sceneIdxOrig));
    if (style === '无主体') assert.equal(once, src);
  }, { runs: 100, label: 'BUG-04-script-metadata' });
});

test('BUG-06 property: maskJS preserves length & newlines; analyzeSceneSync catches @scene shift/dup & global cue', () => {
  const jsGen = arb.record({
    ident: arb.asciiWord(3, 8),
    comment: arb.string('abcdef /()VH_FILM.cue(1)', 0, 20),
    str: arb.string('abcdef VH_FILM.cue(2) ', 0, 20),
    nl: arb.oneOf('\n', '\r\n'),
  });
  forAll(jsGen, ({ ident, comment, str, nl }) => {
    const src = `const ${ident} = "${str}";${nl}// ${comment}${nl}/* ${comment} */${nl}return ${ident};`;
    const masked = maskJS(src);
    assert.equal(masked.length, src.length, 'maskJS must preserve exact length');
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '\n' || src[i] === '\r') assert.equal(masked[i], src[i], 'newline positions immutable');
    }
    assert.ok(!masked.includes('VH_FILM'), 'literals/comments must be masked');
    assert.ok(masked.includes(`const ${ident}`), 'real identifiers preserved');
  }, { runs: 100, label: 'BUG-06-maskJS' });

  const syncGen = arb.record({
    n: arb.int(2, 6),
    swapA: arb.int(0, 5),
    swapB: arb.int(0, 5),
    useGlobalCue: arb.bool(),
    inComment: arb.bool(),
  });
  forAll(syncGen, ({ n, swapA, swapB, useGlobalCue, inComment }) => {
    const script = Array.from({ length: n }, (_, i) => `## S${i + 1} · 场${i + 1}\n1. 旁白内容${i + 1}。`).join('\n\n');
    const order = Array.from({ length: n }, (_, i) => i + 1);
    const a = swapA % n, b = swapB % n;
    [order[a], order[b]] = [order[b], order[a]];
    const shifted = a !== b;
    const cueLine = useGlobalCue ? (inComment ? '// VH_FILM.cue("x")' : 'const t0 = VH_FILM.cue("x");') : 'const t0 = VH_FILM.sceneCue(root, "x");';
    const scenes = order.map((tag, idx) => `// @scene S${tag}\nroot => { ${idx === 0 ? cueLine : ''} return { render(t) {} }; }`).join('\n//---\n');
    const res = analyzeSceneSync(script, scenes);
    const shouldFail = shifted || (useGlobalCue && !inComment);
    assert.equal(res.ok, !shouldFail);
  }, { runs: 100, label: 'BUG-06-scene-sync' });
});

test('BUG-09 property: cover title formatting is strictly lossless', () => {
  forAll(arb.cjk(4, 24), title => {
    const cov = formatCoverTitle(title);
    assert.equal(cov.plain.replace(/\n/g, ''), title.trim(), 'cover title formatting must be lossless');
  }, { runs: 80, label: 'BUG-09-cover' });
});

/* =========================================================================
 * GROUP 2: Layout Geometry Sweep-Line, WCAG Contrast, Assets URL
 * ========================================================================= */

test('BUG-10 property: sweep-line textOverlaps matches O(n^2) oracle exactly', () => {
  const boxGen = arb.record({
    x: arb.int(0, 1600),
    y: arb.int(0, 900),
    w: arb.int(20, 300),
    h: arb.int(16, 120),
    group: arb.oneOf('', '', '', 'g1', 'g2'),
  });
  forAll(arb.array(boxGen, 16, 36), rawBoxes => {
    const boxes = rawBoxes.map((b, i) => ({
      id: `b${i}`, tag: 'div', text: `文本${i}`, x: b.x, y: b.y, w: b.w, h: b.h,
      right: b.x + b.w, bottom: b.y + b.h, clipped: false, overlapGroup: b.group || undefined,
    }));
    const actual = textOverlaps(boxes);
    const expected = [];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const p = boxes[i], q = boxes[j];
        if (p.overlapGroup && p.overlapGroup === q.overlapGroup) continue;
        const ox = Math.min(p.right, q.right) - Math.max(p.x, q.x);
        const oy = Math.min(p.bottom, q.bottom) - Math.max(p.y, q.y);
        if (ox <= 12 || oy <= 8) continue;
        expected.push({ i, j, p, q, area: ox * oy });
      }
    }
    expected.sort((a, b) => b.area - a.area || a.i - b.i || a.j - b.j);
    assert.deepEqual(
      actual.map(o => [o.p.id, o.q.id, o.area]),
      expected.map(o => [o.p.id, o.q.id, o.area]),
    );
  }, { runs: 100, label: 'BUG-10-sweepline-oracle' });
});

test('BUG-11 property: WCAG luminance & contrastRatio metric axioms hold across all sRGB pairs', () => {
  forAll(arb.record({ c1: arb.hexColor(), c2: arb.hexColor() }), ({ c1, c2 }) => {
    const l1 = luminance(c1);
    assert.ok(l1 >= 0 && l1 <= 1, `luminance out of [0,1]: ${l1}`);
    const r12 = contrastRatio(c1, c2), r21 = contrastRatio(c2, c1);
    assert.ok(Math.abs(r12 - r21) < 1e-12, 'symmetry');
    assert.ok(r12 >= 1 - 1e-12 && r12 <= 21 + 1e-12, 'bounded in [1,21]');
    assert.equal(contrastRatio(c1, c1), 1, 'identity');
  }, { runs: 150, label: 'BUG-11-contrast-metrics' });
});

test('BUG-12 & BUG-13 property: fx-block topLevelUrls skips quoted SVG fragments; composite stays bounded', () => {
  const fxSrc = fs.readFileSync(path.join(ROOT, 'assets', 'fx-block.html'), 'utf8');
  const m = /const topLevelUrls\s*=\s*[\s\S]*?return found;\s*\};/.exec(fxSrc);
  assert.ok(m, 'topLevelUrls must exist in assets/fx-block.html');
  const sandbox = {};
  vm.runInNewContext(m[0] + '\nthis.topLevelUrls = topLevelUrls;', sandbox);
  const topLevelUrls = sandbox.topLevelUrls;

  forAll(arb.record({
    id: arb.asciiWord(1, 6),
    file: arb.string('abcdef0123456789', 2, 10),
  }), ({ id, file }) => {
    const css = `url("data:image/svg+xml,<svg><rect filter='url(%23${id})'/></svg>"), url(#${id}), url(assets/${file}.png)`;
    const urls = topLevelUrls(css);
    assert.ok(!urls.some(u => u.startsWith('#') || u.startsWith('%23')), `fragment leaked: ${JSON.stringify(urls)}`);
    assert.ok(urls.includes(`assets/${file}.png`), `real asset lost: ${JSON.stringify(urls)}`);
  }, { runs: 80, label: 'BUG-12-topLevelUrls' });

  forAll(arb.record({
    r1: arb.int(0, 255), g1: arb.int(0, 255), b1: arb.int(0, 255), a: arb.float(0, 1),
    r2: arb.int(0, 255), g2: arb.int(0, 255), b2: arb.int(0, 255),
  }), ({ r1, g1, b1, a, r2, g2, b2 }) => {
    const out = composite({ r: r1, g: g1, b: b1, a }, { r: r2, g: g2, b: b2 });
    for (const k of ['r', 'g', 'b']) assert.ok(out[k] >= 0 && out[k] <= 255);
    assert.deepEqual(composite({ r: r1, g: g1, b: b1, a: 0 }, { r: r2, g: g2, b: b2 }), { r: r2, g: g2, b: b2, a: 1 });
    assert.deepEqual(composite({ r: r1, g: g1, b: b1, a: 1 }, { r: r2, g: g2, b: b2 }), { r: r1, g: g1, b: b1, a: 1 });
  }, { runs: 100, label: 'BUG-13-composite' });
});

/* =========================================================================
 * GROUP 3: Artifact Anti-Laundering, Film, Playback, Frames
 * ========================================================================= */

test('BUG-15 property: artifact staleness propagates monotonically; film.cueInScene rejects missing', () => {
  forAll(arb.record({
    dur: arb.int(20, 600),
    mutatedIdx: arb.int(0, SOURCE_NAMES.length - 1),
    drift: arb.float(0.6, 5.0),
    hasAudio: arb.bool(),
  }), ({ dur, mutatedIdx, drift, hasAudio }) => {
    const baseHashes = Object.fromEntries(SOURCE_NAMES.map((n, i) => [n, `hash-${i}`]));
    const mutatedHashes = { ...baseHashes, [SOURCE_NAMES[mutatedIdx]]: 'mutated-hash' };
    const mkObserved = (currentHashes, videoDur, voiceDur, audioOk) => {
      const renderMedia = { size: 1000, mtimeMs: 1, sha256: 'abc' };
      const voiceMedia = { size: 1200, mtimeMs: 2, sha256: 'def' };
      const renderRec = { version: 1, kind: 'render', sourceHashes: baseHashes, sourceSignature: metadataSignature(baseHashes), sceneHtmlHash: baseHashes['scene.html'], timelineDur: dur, ranges: [[0, dur]], media: renderMedia };
      const voiceRec = { version: 1, kind: 'voice', sourceHashes: baseHashes, sourceSignature: metadataSignature(baseHashes), sceneHtmlHash: baseHashes['scene.html'], timelineDur: dur, ranges: [[0, dur]], media: voiceMedia, renderMedia };
      return {
        current: { sourceHashes: currentHashes, sourceSignature: metadataSignature(currentHashes), sceneHtmlHash: currentHashes['scene.html'], timelineDur: dur, ranges: [[0, dur]], assetIssues: [] },
        state: {
          genStamp: { scriptHash: baseHashes['脚本.md'], scenesHash: baseHashes['scenes.src.js'], sourceHashes: baseHashes },
          render: { artifact: renderRec, dur },
          voice: { artifact: voiceRec, dur },
        },
        sources: { hasScript: true, hasScenes: true },
        render: { exists: true, fingerprint: renderMedia, media: { duration: videoDur, video: { codec_name: 'h264', width: 1920, height: 1080, duration: videoDur }, audio: null } },
        voice: { exists: true, fingerprint: voiceMedia, media: { duration: voiceDur, video: { codec_name: 'h264', width: 1920, height: 1080, duration: voiceDur }, audio: audioOk ? { codec_name: 'aac', channels: 2, sample_rate: 44100, duration: voiceDur } : null } },
        format: { locked: false, pendingBuild: false },
        formatError: null,
        manifestDur: dur,
      };
    };
    const resMut = evaluateArtifactStatus(mkObserved(mutatedHashes, dur, dur, true));
    assert.ok(resMut.stale.render && resMut.stale.voice, 'source change must invalidate render and voice');
    const resDrift = evaluateArtifactStatus(mkObserved(baseHashes, dur, dur + drift, true));
    assert.ok(resDrift.stale.voice, 'duration drift must invalidate voice');
    if (!hasAudio) {
      const resSilent = evaluateArtifactStatus(mkObserved(baseHashes, dur, dur, false));
      assert.ok(resSilent.stale.voice, 'missing audio stream must invalidate voice');
    }
  }, { runs: 60, label: 'BUG-15-artifact-staleness' });

  assert.throws(() => cueInScene([{ s: 0, e: 2, t: '你好世界' }], 0, 5, '不存在的关键词'));
});

test('BUG-16 property: playbackTime locks to audio when playing, holds when buffering/seeking, always bounded', () => {
  forAll(arb.record({
    dur: arb.float(1, 600),
    time: arb.float(0, 600),
    delta: arb.float(0, 10),
    audioCur: arb.float(-5, 700),
    readyState: arb.int(0, 4),
    seeking: arb.bool(),
    paused: arb.bool(),
    ended: arb.bool(),
    rate: arb.float(-2, 20),
  }), ({ dur, time, delta, audioCur, readyState, seeking, paused, ended, rate }) => {
    const clampedTime = Math.min(time, dur);
    const audio = { currentTime: audioCur, readyState, seeking, paused, ended, duration: dur };
    const next = playbackTime(clampedTime, delta, dur, audio);
    assert.ok(next >= 0 && next <= dur, `playbackTime out of bounds: ${next}`);
    const audioActive = readyState >= 2 && !seeking && !paused && !ended;
    if (audioActive) {
      assert.equal(next, Math.max(0, Math.min(dur, audioCur)));
    } else if (seeking || readyState < 2 || (paused && !ended)) {
      assert.equal(next, clampedTime);
    }
    const r = playbackRate(rate);
    assert.ok(r > 0 && r <= 4, `rate out of bounds: ${r}`);
  }, { runs: 150, label: 'BUG-16-playback-clock' });
});

test('BUG-17 & BUG-18 property: frameIsComplete rejects truncated JPEGs; dedupeFrames is idempotent & digest-preserving', () => {
  const validJpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(64, 0x42), Buffer.from([0xFF, 0xD9])]);
  withTmp('vh-pbt-frames-', dir => {
    const jpgFile = path.join(dir, 'ok.jpg');
    fs.writeFileSync(jpgFile, validJpeg);
    assert.equal(frameIsComplete(jpgFile, 'jpg'), true);
    forAll(arb.int(0, validJpeg.length - 1), k => {
      const f = path.join(dir, `t-${k}.jpg`);
      fs.writeFileSync(f, validJpeg.subarray(0, k));
      assert.equal(frameIsComplete(f, 'jpg'), false);
    }, { runs: 40, label: 'BUG-17-jpeg-trunc' });
  });

  forAll(arb.array(arb.int(0, 3), 2, 12), kinds => {
    withTmp('vh-pbt-dedupe-', dir => {
      const payloads = [0, 1, 2, 3].map(k => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(40, k + 1), Buffer.from([0xFF, 0xD9])]));
      kinds.forEach((k, i) => fs.writeFileSync(path.join(dir, `${String(i).padStart(5, '0')}.jpg`), payloads[k]));
      const before = framesDigest(dir);
      dedupeFrames(dir);
      assert.deepEqual(framesDigest(dir), before, 'dedupeFrames must preserve exact digest');
      assert.equal(dedupeFrames(dir).linked, 0, 'dedupeFrames must be idempotent');
    });
  }, { runs: 30, label: 'BUG-17-dedupe' });
});

/* =========================================================================
 * GROUP 4: Credentials, Automation Convergence, Change Contract, OpenCode, Schedule
 * ========================================================================= */

test('BUG-22 & BUG-24 property: keyFingerprint hides secret; automationPolicy bounds maxRepairs & disables review/read-only', () => {
  forAll(arb.record({
    key: arb.string('sk-abcdefghijklmnopqrstuvwxyz0123456789', 16, 40),
    validRepairs: arb.int(0, 5),
    badRepairs: arb.oneOf(-1, 6, 10, 1.5, NaN),
    enabled: arb.bool(),
  }), ({ key, validRepairs, badRepairs, enabled }) => {
    const fp = keyFingerprint(key);
    assert.match(fp, /^[0-9a-f]{8}$/);
    assert.equal(keyFingerprint(`  ${key}\n`), fp);
    assert.ok(!fp.includes(key));

    const pol = automationPolicy('.', { enabled, maxRepairs: validRepairs });
    assert.deepEqual(pol, { enabled, maxRepairs: validRepairs });
    assert.throws(() => automationPolicy('.', { enabled: true, maxRepairs: badRepairs }));
    assert.equal(webAutomationPolicy('.', 'edit', '帮我看看画面排版有没有问题').enabled, false);
    assert.equal(webAutomationPolicy('.', 'edit', '只读分析一下，不要修改任何文件').enabled, false);
  }, { runs: 80, label: 'BUG-22-24-key-automation' });
});

test('BUG-26, BUG-27 & BUG-28 property: read-only scope persistence, opencode recovery/network, schedule single-truth & 24h partition', () => {
  assert.equal(isDiscussionOnly('只读分析一下，不要修改任何文件'), true);
  assert.equal(isExplicitMutation('只读分析一下，不要修改任何文件'), false);
  assert.equal(isReviewRequest('帮我看看画面排版有没有问题'), true);
  assert.equal(isPureContinuation('继续'), true);
  assert.equal(nextReadOnlyScope(true, '帮我看看效果怎么样'), true);
  assert.equal(nextReadOnlyScope(true, '继续'), true);
  assert.equal(nextReadOnlyScope(true, '现在请修改第3场文案'), false);

  forAll(arb.oneOf('ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'socket hang up'), tok => {
    assert.equal(classifyEventError({ type: 'error', error: { message: `fail: ${tok}` } }), 'network');
  }, { runs: 20, label: 'BUG-27-net' });

  assert.equal(recoveredAfterError([
    { type: 'error', error: { message: 'ECONNRESET' } },
    { type: 'tool_use', part: { tool: 'bash', state: { status: 'completed', output: 'ok', metadata: { exit: 0 } } } },
    { type: 'text', part: { text: 'done' } },
  ]), true);
  assert.equal(recoveredAfterError([
    { type: 'error', error: { message: 'ECONNRESET' } },
    { type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', output: 'Traceback (most recent call last):\nError', metadata: { exit: 0 } } } },
    { type: 'text', part: { text: 'done' } },
  ]), false);
  assert.equal(taskNotices({ running: true, status: 'running', error: 'old' }).warnings.length, 0);

  forAll(arb.record({
    legacyStatus: arb.oneOf('pending', 'running', 'done', 'failed', 'stopped', undefined),
    hasProject: arb.bool(),
    taskState: arb.oneOf('running', 'done', 'failed', 'stopped'),
  }), ({ legacyStatus, hasProject, taskState }) => {
    const inspect = () => ({ running: taskState === 'running', status: taskState, deliverable: { ready: taskState === 'done', stale: false } });
    const base = hasProject ? { id: '1', topic: 't', project: 'projects/a' } : { id: '1', topic: 't' };
    assert.equal(deriveStatus({ ...base, status: legacyStatus }, inspect), deriveStatus(base, inspect));
  }, { runs: 80, label: 'BUG-28-deriveStatus' });

  const fmt = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  forAll(arb.record({ a: arb.int(0, 1439), b: arb.int(0, 1439), t: arb.int(0, 1439) }), ({ a, b, t }) => {
    if (a === b) return;
    const d = new Date(2026, 5, 15, Math.floor(t / 60), t % 60, 0);
    assert.equal(withinWindow(d, fmt(a), fmt(b)), !withinWindow(d, fmt(b), fmt(a)));
  }, { runs: 200, label: 'BUG-28-window-partition' });

  forAll(arb.record({ buildOn: arb.bool(), pubOn: arb.bool() }), ({ buildOn, pubOn }) => {
    const now = new Date(2026, 5, 15, 20, 30, 0).getTime();
    const q = {
      items: [{ id: '1', topic: 't' }],
      build: { enabled: buildOn, from: '00:00', to: '00:00' },
      publish: { enabled: pubOn, from: '00:00', to: '00:00' },
    };
    assert.equal(shouldBuild(q, now).ok, buildOn);
    assert.equal(shouldPublish(q, [{ id: 'p1' }], now).ok, pubOn);
  }, { runs: 40, label: 'BUG-28-orthogonal' });
});

/* =========================================================================
 * GROUP 5: Publish Guard, Audience, URL/DOI, Partitions, Promotion, Tags
 * ========================================================================= */

test('BUG-29 & BUG-30 property: 5xx never triggers rate cooldown; unknown blocks forever; audience leak detector', () => {
  forAll(arb.record({
    status: arb.int(500, 599),
    bait: arb.oneOf('请求过快或风控', '406 频繁提交', '502 Bad Gateway'),
  }), ({ status, bait }) => {
    const res = classifyPublishError({ httpStatus: status, message: bait });
    assert.equal(res.kind, 'upstream');
    assert.equal(res.retryable, true);
    assert.equal(res.waitMs, undefined);
  }, { runs: 100, label: 'BUG-29-5xx-immunity' });

  withTmp('vh-pbt-guard-', dir => {
    recordAttempt(dir, { project: 'p1', fingerprint: 'fp1', outcome: 'submitted', bvid: 'BV1xx' });
    assert.equal(checkBeforePublish(dir, { project: 'p1', fingerprint: 'fp1' }).ok, false);
    assert.equal(checkBeforePublish(dir, { project: 'p1', fingerprint: 'fp2', blockSameProject: true }).ok, false);
    recordAttempt(dir, { project: 'p2', fingerprint: 'fp3', outcome: 'unknown' });
    forAll(arb.int(0, 365 * 86400000), dt => {
      const chk = checkBeforePublish(dir, { project: 'p3', fingerprint: 'fp4', now: Date.now() + dt });
      assert.equal(chk.ok, false);
      assert.equal(chk.reason, 'unknown');
    }, { runs: 30, label: 'BUG-29-unknown-permanent' });
  });

  forAll(arb.record({
    field: arb.oneOf(...Object.keys(AUDIENCE_FIELDS)),
    leak: arb.oneOf('claims.json', '脚本.md', 'scenes.src.js', 'out/.vh-task.json', '/Users/alice/video', 'http://127.0.0.1:8144/a'),
  }), ({ field, leak }) => {
    const copy = { main: '标题', desc: '简介', tags: 'AI', comment: '置顶', [field]: `内容包含 ${leak} 说明` };
    assert.ok(audienceIssues(copy).errors.length >= 1, `missed leak ${leak} in ${field}`);
  }, { runs: 60, label: 'BUG-30-audience-leaks' });

  forAll(arb.oneOf('提示词工程', '网页抓取原理', '模型返回格式'), soft => {
    assert.equal(audienceIssues({ main: soft, desc: soft, tags: 'AI', comment: soft }).errors.length, 0);
  }, { runs: 15, label: 'BUG-30-soft-terms' });
});

test('BUG-31 property: DOI/arXiv identity equivalence & mergeIntoDescription <=2000 cap, atomicity, idempotence', () => {
  forAll(arb.record({
    prefix: arb.int(1000, 99999),
    suffix: arb.string('abcdefghijklmnopqrstuvwxyz0123456789.-', 4, 12),
    ym: arb.int(2001, 2612),
    num: arb.int(10000, 99999),
    v1: arb.int(1, 5),
    v2: arb.int(1, 5),
  }), ({ prefix, suffix, ym, num, v1, v2 }) => {
    const cleanSuffix = suffix.replace(/[.-]+$/, '') || 'abc1';
    const doi = `10.${prefix}/${cleanSuffix}`;
    assert.equal(urlIdentity(`doi:${doi}`), urlIdentity(doi));
    assert.equal(urlIdentity(`https://doi.org/${doi}`), urlIdentity(doi));
    assert.equal(urlIdentity(`https://dx.doi.org/${doi}`), urlIdentity(doi));
    const ax = `${ym}.${num}`;
    assert.equal(urlIdentity(`https://arxiv.org/abs/${ax}v${v1}`), urlIdentity(`https://arxiv.org/pdf/${ax}v${v2}`));
    assert.equal(arxivUrl(`arXiv:${ax}v${v1}`), `https://arxiv.org/abs/${ax}`);
  }, { runs: 100, label: 'BUG-31-url-identity' });

  forAll(arb.record({
    descLen: arb.int(20, 1700),
    urls: arb.uniqueArray(arb.httpUrl(), 1, 10),
  }), ({ descLen, urls }) => {
    const desc = '正文内容。'.repeat(Math.ceil(descLen / 5)).slice(0, descLen);
    const sources = urls.map((u, i) => ({ label: `来源${i}`, url: u }));
    const m1 = mergeIntoDescription(desc, sources, { limit: 2000 });
    assert.ok(m1.text.length <= 2000, `overflowed 2000 chars: ${m1.text.length}`);
    for (const u of urls) {
      if (m1.text.includes(u.slice(0, Math.min(u.length, 24)))) {
        assert.ok(m1.text.includes(u), `URL truncated mid-string: ${u}`);
      }
    }
    const m2 = mergeIntoDescription(m1.text, missingReferences(m1.text, sources), { limit: 2000 });
    assert.equal(m2.added, 0, 'merging missingReferences a second time must add 0 entries');
  }, { runs: 60, label: 'BUG-31-merge-refs' });
});

test('BUG-32, BUG-33 & BUG-34 property: partitions exclude parents; promotion emits id=3 only when enabled; tags & publish checks', () => {
  forAll(arb.array(arb.record({
    id: arb.int(1, 50),
    kids: arb.array(arb.record({ id: arb.int(100, 999), name: arb.cjk(2, 5), desc: arb.cjk(2, 8) }), 0, 4),
  }), 1, 6), parents => {
    const tree = parents.map(p => ({
      id: p.id, name: `父${p.id}`, parent: 0,
      children: p.kids.map(k => ({ id: k.id, name: k.name, parent: p.id, description: k.desc })),
    }));
    const flat = flattenPartitions(tree);
    for (const row of flat) {
      assert.ok(row.parent !== 0, 'parent category must never leak as selectable');
      assert.ok(typeof row.description === 'string');
    }
  }, { runs: 60, label: 'BUG-32-partitions' });

  forAll(arb.record({ a: arb.asciiWord(4, 10), b: arb.asciiWord(4, 10), c: arb.asciiWord(4, 10) }), ({ a, b, c }) => {
    const merged = mergeLoginCookies({
      setCookie: [`SESSDATA=${a}; Path=/`, `bili_jct=${b}; Path=/`],
      url: `https://www.bilibili.com/?SESSDATA=${c}&buvid3=dev1`,
    });
    assert.equal(merged.SESSDATA, a, 'Set-Cookie must take precedence over URL');
    assert.equal(pickCookies({ ...merged, evil: 'drop' }).evil, undefined);
  }, { runs: 50, label: 'BUG-32-cookies' });

  forAll(arb.record({
    enabled: arb.bool(),
    verifyId: arb.oneOf(3, -1, 0, 1, null, undefined),
  }), ({ enabled, verifyId }) => {
    const payload = buildPayload({
      title: '测试标题', tid: 208, copyright: 1, desc: '测试简介', tags: 'AI,技术',
      promotion: enabled ? { enabled: true } : { enabled: false },
      video: { filename: 'vid.mp4' },
      cover: 'https://i0.hdslb.com/bfs/archive/a.jpg',
    });
    if (!enabled) {
      assert.equal(payload.porder, undefined);
      assert.equal(payload.creation_statement, undefined);
    } else {
      assert.deepEqual(payload.creation_statement, { id: 3 });
      assert.equal(payload.porder.flow_id, 1);
      assert.equal(payload.porder.order_id, undefined);
      assert.equal(payload.porder.industry_id, undefined);
    }
    const ver = verifyMarketingStatement(verifyId == null ? {} : { creationStatementId: verifyId });
    assert.equal(ver.state, verifyId === 3 ? 'confirmed' : typeof verifyId === 'number' ? 'mismatch' : 'unverified');
  }, { runs: 60, label: 'BUG-33-promotion' });

  forAll(arb.array(arb.cjk(2, 6), 1, 8), words => {
    const raw = words.join('， ') + '、' + words[0];
    const parts = splitTags(raw);
    assert.equal(parts.length, words.length + 1);
    assert.ok(parts.every(t => t.length > 0 && t === t.trim()));
    assert.deepEqual(splitTags(parts), parts, 'splitTags must be idempotent on array input');
    assert.deepEqual(normalizeForm({ title: '测试', tid: 208, copyright: 1, desc: '简介', tags: raw }).tags, parts);
  }, { runs: 60, label: 'BUG-34-tags' });

  forAll(arb.record({ title: arb.cjk(4, 12), t1: arb.cjk(2, 4), t2: arb.cjk(2, 4) }), ({ title, t1, t2 }) => {
    const md = `## 标题\n1. ${title}\n\n## 简介\n这是一段合规的视频简介，讲清楚核心问题与来源。\n\n## 标签\n${t1} · ${t2}\n\n## 置顶评论\n欢迎留言讨论。\n`;
    assert.ok(parsePublish(md).main);
    const chk = checkPublish(md);
    assert.ok(chk.warnings.some(w => /编号|1\./.test(w.message || w.msg || w)));
    assert.ok(chk.warnings.some(w => /·|分隔|中点/.test(w.message || w.msg || w)));
  }, { runs: 40, label: 'BUG-34-publish-warnings' });
});

/* =========================================================================
 * GROUP 6: Research Pack, Topic Dedup, Content Profile, Discovery, Security
 * ========================================================================= */

test('BUG-35, BUG-36 & BUG-37 property: researchPack exact UTF-16 slice identity; dedup axioms; discovery JSON', () => {
  forAll(arb.record({
    p1: arb.cjk(40, 120),
    p2: arb.cjk(40, 120),
    maxChars: arb.int(800, 3000),
  }), ({ p1, p2, maxChars }) => {
    withTmp('vh-pbt-rpack-', dir => {
      const rel = 'out/topic-research/r1.json';
      fs.mkdirSync(path.join(dir, 'out/topic-research'), { recursive: true });
      const body = `# Heading\n\n${p1} 98.5% benchmark latency 12ms.\n\n## Details\n\n${p2} throughput 4.2x.\n\nExplore More\nRelated Stories\nAll rights reserved.`;
      const pages = [{ url: 'https://example.com/a', body }];
      fs.writeFileSync(path.join(dir, rel), JSON.stringify({ version: 1, pages }));
      const pack = researchPack(dir, rel, { maxChars });
      for (const item of pack.items) {
        assert.equal(pages[item.source.pageIndex].body.slice(item.source.start, item.source.end), item.text, 'must be verbatim UTF-16 slice');
      }
      const totalChars = pack.items.reduce((sum, item) => sum + item.text.length, 0);
      assert.ok(totalChars <= maxChars, `total chars ${totalChars} exceeded maxChars ${maxChars}`);
    });
  }, { runs: 30, label: 'BUG-35-research-pack' });

  forAll(arb.record({
    u: arb.httpUrl(),
    utm: arb.asciiWord(2, 6),
    frag: arb.asciiWord(2, 6),
    t1: arb.cjk(10, 22),
    t2: arb.cjk(10, 22),
    explicit: arb.oneOf('intel', 'science', 'opinion'),
  }), ({ u, utm, frag, t1, t2, explicit }) => {
    assert.equal(sourceIdentity(`${u}?utm_source=${utm}&fbclid=1#${frag}`), sourceIdentity(u));
    const a = { topic: t1, subject: t1.slice(0, 6), coreQuestion: t1 };
    const b = { topic: t2, subject: t2.slice(0, 6), coreQuestion: t2 };
    assert.ok(duplicateOf(a, [a]), 'duplicateOf must be reflexive');
    assert.equal(hasConceptOverlap(a, b), hasConceptOverlap(b, a), 'hasConceptOverlap must be symmetric');
    assert.equal(resolveContentProfile({ explicit, text: 'AI GPU benchmark' }), explicit);
  }, { runs: 100, label: 'BUG-36-dedup-profile' });

  forAll(arb.cjk(6, 14), topic => {
    const payload = JSON.stringify({ candidates: [{ topic, coreQuestion: topic + '？', why: '理由充分且具体说明原因', outline: '先讲背景再拆解原理步骤' }] });
    const wrapped = `好的，这是结果：\n\`\`\`json\n${payload}\n\`\`\`\n希望有帮助。`;
    const parsed = parseCandidates(wrapped);
    assert.ok(Array.isArray(parsed) && parsed.length === 1 && parsed[0].topic === topic);
  }, { runs: 30, label: 'BUG-37-discovery-parse' });
});

test('BUG-39..47 property: loopback Host/Origin, publicParts traversal, byteRange bounds, lock capability, cleanupTestRoot', () => {
  forAll(arb.record({
    port: arb.int(1024, 65535),
    evilHost: arb.oneOf('evil.com', '127.0.0.1.evil.com', 'localhost.attacker.org', '192.168.1.1'),
    seg: arb.oneOf('..', '.env', '.git', 'node_modules', 'a\\b', 'a\0b'),
    size: arb.int(1, 100000),
    start: arb.int(0, 120000),
    end: arb.int(0, 120000),
  }), ({ port, evilHost, seg, size, start, end }) => {
    assert.equal(hostError({ headers: { host: `127.0.0.1:${port}` }, socket: { localPort: port } }), null);
    assert.ok(hostError({ headers: { host: `${evilHost}:${port}` }, socket: { localPort: port } }) !== null);
    assert.ok(originError({ headers: { host: `127.0.0.1:${port}`, origin: 'null' }, socket: { localPort: port } }) !== null);
    assert.ok(originError({ headers: { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'cross-site' }, socket: { localPort: port } }) !== null);
    assert.throws(() => publicParts(`projects/a/${seg}/file.txt`));

    const r = byteRange(`bytes=${start}-${end}`, size);
    if (start >= size || end < start) assert.equal(r, false);
    else assert.ok(r && r.start === start && r.end === Math.min(end, size - 1) && r.start <= r.end && r.end < size);
  }, { runs: 120, label: 'BUG-39-http-public-range' });

  withTmp('vh-pbt-lock-', dir => {
    const lock = acquireProductionLock(dir, { command: 'test', env: {} });
    try {
      const token = lock.env[PRODUCTION_LOCK_TOKEN_ENV];
      const ownerText = fs.readFileSync(path.join(dir, '.vh-production.lock', 'owner.json'), 'utf8');
      assert.ok(!ownerText.includes(token), 'raw capability token must never be written to disk');
      const status = readProductionLock(dir);
      assert.equal(status.busy, true);
      assert.ok(!JSON.stringify(status).includes(token), 'status must never expose capability');
      assert.throws(() => acquireProductionLock(dir, {
        env: { [PRODUCTION_LOCK_TOKEN_ENV]: '0'.repeat(64), [PRODUCTION_LOCK_PROJECT_ENV]: dir },
      }), err => err.code === 'PRODUCTION_LOCK_DELEGATION');
    } finally {
      lock.release();
    }
  });

  forAll(arb.record({
    id1: arb.asciiWord(4, 8), id2: arb.asciiWord(4, 8),
    att1: arb.asciiWord(4, 8), att2: arb.asciiWord(4, 8),
  }), ({ id1, id2, att1, att2 }) => {
    assert.equal(markerMatchesTask({ taskId: id1, attemptId: att1, pid: 999999 }, { id: id2, attemptId: att2, pid: 999999 }), id1 === id2 && att1 === att2);
  }, { runs: 80, label: 'BUG-41-process-lifecycle' });

  withTmp('vh-pbt-runner-', base => {
    const root = createTestRoot(base);
    const unmarked = fs.mkdtempSync(path.join(base, 'vh-test-run-unmarked-'));
    assert.equal(cleanupTestRoot(unmarked, base), false);
    assert.equal(fs.existsSync(unmarked), true);
    assert.equal(cleanupTestRoot(root, base), true);
    assert.equal(fs.existsSync(root), false);
  });
});

/* =========================================================================
 * GROUP 7: Permanent Shrinking Property Regressions for All 18 Fixed
 * Counterexample Groups (CE-03..CE-24)
 * ========================================================================= */

test('CE-03 property: cleanupTestRoot rejects symlinks and foreign-PID markers without deleting victim', () => {
  forAll(arb.int(100000, 999999), fakePid => {
    if (fakePid === process.pid) return;
    withTmp('ce03-base-', base => withTmp('ce03-other-', elsewhere => {
      const victim = createTestRoot(base);
      const evilLink = path.join(elsewhere, 'evil-link');
      fs.symlinkSync(victim, evilLink);
      assert.equal(cleanupTestRoot(evilLink, base), false, 'must reject symlink');
      assert.equal(fs.existsSync(victim), true, 'victim must survive symlink attack');

      // Foreign-PID marker must also be rejected
      const markerPath = path.join(victim, '.vh-test-run.json');
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      fs.writeFileSync(markerPath, JSON.stringify({ ...marker, pid: fakePid }));
      assert.equal(cleanupTestRoot(victim, base), false, 'must reject foreign-PID marker');
      assert.equal(fs.existsSync(victim), true, 'victim must survive foreign-PID check');

      // Restoring own PID allows legitimate cleanup
      fs.writeFileSync(markerPath, JSON.stringify({ ...marker, pid: process.pid }));
      assert.equal(cleanupTestRoot(victim, base), true);
      assert.equal(fs.existsSync(victim), false);
    }));
  }, { runs: 15, label: 'CE-03-symlink-pid' });
});

test('CE-04 property: describeEvent redacts secrets BEFORE 400-char slice across all boundary offsets', () => {
  forAll(arb.record({
    padLen: arb.int(350, 410),
    secretBody: arb.string('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 16, 30),
    kind: arb.oneOf('text', 'completed', 'error-tool', 'error-event'),
  }), ({ padLen, secretBody, kind }) => {
    const secret = `sk-live-${secretBody}`;
    const redact = s => String(s).split(secret).join('[REDACTED]');
    const raw = 'x'.repeat(padLen) + secret + ' trailing';
    const event = kind === 'text'
      ? { type: 'text', part: { text: raw } }
      : kind === 'completed'
        ? { type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', output: raw } } }
        : kind === 'error-tool'
          ? { type: 'tool_use', part: { tool: 'shell', state: { status: 'error', output: raw } } }
          : { type: 'error', error: { message: raw } };
    const line = describeEvent(event, redact);
    assert.ok(!line.includes(secret.slice(0, 12)), `secret prefix leaked at padLen=${padLen}: ${line.slice(-30)}`);
  }, { runs: 100, label: 'CE-04-redact-before-slice' });
});

test('CE-05 property: publish-guard enforces 30m risk cooldown on -412 & measures rate cooldown from finishedAt', () => {
  forAll(arb.record({
    elapsedMin: arb.int(0, 29),
    uploadDurMin: arb.int(11, 25),
    rateElapsedSec: arb.int(1, 500),
  }), ({ elapsedMin, uploadDurMin, rateElapsedSec }) => {
    withTmp('ce05-pbt-', dir => {
      const cls = classifyPublishError({ httpStatus: 412, code: -412 });
      assert.equal(cls.kind, 'risk');
      recordAttempt(dir, { project: 'p1', fingerprint: 'fp1', outcome: 'rejected', kind: 'risk' });
      const now = Date.now() + elapsedMin * 60_000;
      const afterRisk = checkBeforePublish(dir, { project: 'p2', fingerprint: 'fp2', now });
      assert.equal(afterRisk.ok, false, `risk block ${elapsedMin}m ago must still enforce 30m cooldown`);

      // Separate dir: long upload (>10m) ending in 406 rate limit must cool down from finishedAt
      withTmp('ce05-rate-', dir2 => {
        fs.mkdirSync(path.join(dir2, 'out'), { recursive: true });
        const finishedAt = now - rateElapsedSec * 1000;
        const startedAt = finishedAt - uploadDurMin * 60_000;
        fs.writeFileSync(path.join(dir2, 'out', '.vh-publish-journal.json'), JSON.stringify({
          version: 1,
          entries: [{ at: startedAt, finishedAt, project: 'p3', attemptId: 'a1', outcome: 'not-submitted', kind: 'rate', fingerprint: 'fp3' }],
        }));
        const afterRate = checkBeforePublish(dir2, { project: 'p4', fingerprint: 'fp4', now });
        assert.equal(afterRate.ok, false, `rate limit finished ${rateElapsedSec}s ago must still block`);
      });
    });
  }, { runs: 25, label: 'CE-05-publish-guard-cooldown' });
});

test('CE-06 property: acquireProductionLock directly recovers stale abandoned .transaction gate without prior readProductionLock', () => {
  forAll(arb.int(35_000, 120_000), staleAgeMs => {
    withTmp('ce06-pbt-', dir => {
      const first = acquireProductionLock(dir, { command: 'test', env: {} });
      first.release();
      const gate = path.join(dir, '.vh-production.lock', '.transaction');
      fs.mkdirSync(gate, { mode: 0o700 });
      const oldSec = (Date.now() - staleAgeMs) / 1000;
      fs.utimesSync(gate, oldSec, oldSec);
      const second = acquireProductionLock(dir, { command: 'test', env: {} });
      try {
        assert.equal(readProductionLock(dir).busy, true);
      } finally {
        second.release();
      }
    });
  }, { runs: 15, label: 'CE-06-lock-tx-recovery' });
});

test('CE-07 property: frameIsComplete accepts exact 12-byte PNG IEND and rejects truncated or bad-CRC PNGs', () => {
  const PNG_HDR = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);
  forAll(arb.record({
    bodyLen: arb.int(8, 128),
    corruptIdx: arb.int(0, 11),
    cutBytes: arb.int(1, 11),
  }), ({ bodyLen, corruptIdx, cutBytes }) => {
    withTmp('ce07-pbt-', dir => {
      const valid = Buffer.concat([PNG_HDR, Buffer.alloc(bodyLen, 0x22), PNG_IEND]);
      const fValid = path.join(dir, 'ok.png');
      fs.writeFileSync(fValid, valid);
      assert.equal(frameIsComplete(fValid, 'png'), true, 'must accept valid 12-byte IEND PNG');

      const truncated = valid.subarray(0, valid.length - cutBytes);
      const fTrunc = path.join(dir, 'trunc.png');
      fs.writeFileSync(fTrunc, truncated);
      assert.equal(frameIsComplete(fTrunc, 'png'), false, `must reject PNG truncated by ${cutBytes} bytes`);

      const badCrc = Buffer.from(valid);
      badCrc[badCrc.length - 12 + corruptIdx] ^= 0xff;
      const fBad = path.join(dir, 'bad.png');
      fs.writeFileSync(fBad, badCrc);
      assert.equal(frameIsComplete(fBad, 'png'), false, `must reject corrupted IEND byte ${corruptIdx}`);
    });
  }, { runs: 30, label: 'CE-07-png-iend' });
});

test('CE-09 property: timingObservation stops at ## appendix and accepts 1./1、/1) markers consistently', () => {
  const digest = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
  forAll(arb.record({
    marker: arb.oneOf('1. ', '1、', '1) '),
    line: arb.cjk(4, 14),
    appendixHead: arb.oneOf('数字与来源', '附录', '参考资料'),
    appendixLine: arb.cjk(4, 14),
  }), ({ marker, line, appendixHead, appendixLine }) => {
    withTmp('ce09-pbt-', dir => {
      fs.writeFileSync(path.join(dir, '脚本.md'), `## S1 · 开场\n${marker}${line}\n\n## ${appendixHead}\n1. ${appendixLine}\n`);
      const groups = [[line]];
      fs.writeFileSync(path.join(dir, 'timing.json'), JSON.stringify({
        schemaVersion: 1,
        measurement: { voice: 'zh-CN-XiaoxiaoNeural', speed: 1.25 },
        dur: 3.0, scenes: [[0.5, 2.5]], subs: [{ s: 0.5, e: 2.5, t: line }],
        textHash: digest(groups.flat()), groupsHash: digest(groups),
      }));
      assert.equal(timingObservation(dir).state, 'valid');
    });
  }, { runs: 30, label: 'CE-09-timing-observation' });
});

test('CE-10 & CE-11 property: sharedFingerprint tracks tail runtime; parseSceneRanges ignores commented addScene & agrees with parseSceneBodies', () => {
  forAll(arb.record({
    d1: arb.float(0.1, 2.0),
    d2: arb.float(0.1, 2.0),
    nScenes: arb.int(1, 5),
    nCommented: arb.int(1, 3),
  }), ({ d1, d2, nScenes, nCommented }) => {
    const a = +d1.toFixed(2), b = +d2.toFixed(2);
    const body = Array.from({ length: nScenes }, (_, i) => `addScene(${i * 5},${(i + 1) * 5},root=>({render(){}}));`).join('\n');
    const comments = Array.from({ length: nCommented }, (_, i) => `// example addScene(${i},${i + 1},()=>{})`).join('\n');
    const html1 = `<html>${comments}\nconst scenes = [];\n${body}\nconst DURATION = ${nScenes * 5};\nwindow.__vhTrans=[{d:${a}}];</html>`;
    const html2 = `<html>${comments}\nconst scenes = [];\n${body}\nconst DURATION = ${nScenes * 5};\nwindow.__vhTrans=[{d:${b}}];</html>`;
    if (a !== b) {
      assert.notEqual(sharedFingerprint(html1), sharedFingerprint(html2), 'tail runtime change must invalidate sharedFingerprint');
    }
    assert.equal(parseSceneRanges(html1).ranges.length, nScenes);
    assert.equal(parseSceneBodies(html1).length, nScenes);
  }, { runs: 80, label: 'CE-10-11-cache-ranges' });
});

test('CE-12 property: doiUrl strips trailing slash & ignores query params; arxivUrl handles /html/ & vN; normalizeUrl is idempotent', () => {
  forAll(arb.record({
    prefix: arb.int(1000, 99999),
    suf: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 3, 10),
    ym: arb.int(2101, 2612),
    num: arb.int(10000, 99999),
    ver: arb.int(1, 9),
    tail: arb.string('，。、.,;!?）】」', 0, 5),
  }), ({ prefix, suf, ym, num, ver, tail }) => {
    const doi = `10.${prefix}/${suf}`;
    assert.equal(doiUrl(`https://doi.org/${doi}/`), `https://doi.org/${doi}`);
    assert.equal(urlIdentity(`https://doi.org/${doi}/`), urlIdentity(doi));
    assert.notEqual(urlIdentity(`https://example.com/?ref=${doi}`), `https://doi.org/${doi}`, 'query-param DOI must not hijack URL identity');
    assert.equal(urlIdentity(`https://arxiv.org/html/${ym}.${num}v${ver}`), `arxiv:${ym}.${num}`);
    assert.equal(arxivUrl(`arXiv:${ym}.${num}v${ver}`), `https://arxiv.org/abs/${ym}.${num}`);
    const raw = `https://example.com/a${tail}`;
    const n1 = normalizeUrl(raw);
    assert.equal(normalizeUrl(n1), n1, `normalizeUrl must be idempotent on "${raw}"`);
  }, { runs: 120, label: 'CE-12-url-identity' });
});

test('CE-13 & CE-14 property: local-day cap & minGapMinutes across retired discoveryTopics', () => {
  forAll(arb.record({
    hour1: arb.int(0, 22),
    gapMin: arb.int(1, 59),
  }), ({ hour1, gapMin }) => {
    const t1 = new Date(2026, 5, 15, hour1, 0, 0).getTime();
    const t2 = t1 + gapMin * 60_000;
    const q1 = { items: [{ id: '1', topic: 't1', dispatchedAt: t1, publishedAt: t1 }], build: { enabled: true }, publish: { enabled: true, from: '00:00', to: '00:00', maxPerRun: 1 } };
    assert.equal(dispatchedToday(q1, t2), 1, 'same local day must count previous dispatch');
    assert.equal(shouldPublish(q1, [{ id: 'p2' }], t2).ok, false, 'same local day maxPerRun=1 must cap');

    const q2 = {
      items: [{ id: '2', topic: 'next' }],
      discoveryTopics: [{ id: '1', topic: 'done', dispatchedAt: t1, status: 'queued' }],
      build: { enabled: true, from: '00:00', to: '00:00', dailyLimit: 5, minGapMinutes: 120 },
    };
    assert.equal(shouldBuild(q2, t2, { dispatchedToday: 1, anyRunning: false }).ok, false, 'retired discoveryTopics dispatch must enforce minGapMinutes');
  }, { runs: 60, label: 'CE-13-14-local-day-gap' });
});

test('CE-15 & CE-16 property: durationWriteRefusal blocks deleting durationLimit; formatWriteRefusal ignores commented ORIENT', () => {
  forAll(arb.record({
    extraKey: arb.asciiWord(3, 8),
    orient: arb.oneOf('16:9', '9:16'),
  }), ({ extraKey, orient }) => {
    withTmp('ce1516-pbt-', dir => {
      fs.writeFileSync(path.join(dir, 'PROJECT.json'), '{}');
      initializeDurationLimit(dir);
      assert.equal(durationMeasurementRequired(dir), true);
      assert.ok(durationWriteRefusal(dir, 'PROJECT.json', JSON.stringify({ [extraKey]: 1 })) !== null, 'deleting durationLimit must be refused');

      const expectedOrient = orient === '16:9' ? 'landscape' : 'portrait';
      const oppositeOrient = orient === '16:9' ? 'portrait' : 'landscape';
      fs.writeFileSync(path.join(dir, 'engine.tpl.html'), `const ORIENT = '${expectedOrient}';\n`);
      selectVideoFormat(dir, orient);
      const sneaky = `// const ORIENT = '${expectedOrient}';\nconst ORIENT = '${oppositeOrient}';\n`;
      assert.ok(formatWriteRefusal(dir, 'engine.tpl.html', sneaky) !== null, 'commented ORIENT must never bypass format lock');
    });
  }, { runs: 25, label: 'CE-15-16-write-guards' });
});

test('CE-17 property: maskJS handles nested template literals & arithmetic vs regex division without desync', () => {
  const script = '## S1 · 场1\n1. 测试旁白。\n';
  forAll(arb.record({
    lhs: arb.int(1, 100),
    inner: arb.asciiWord(2, 6),
    nl: arb.oneOf('\n', '\r\n'),
  }), ({ lhs, inner, nl }) => {
    const s1 = `root => {${nl}  const x = \`a \${\`${inner}\`} b\`;${nl}  VH_FILM.cue(1);${nl}  return { render(){} };${nl}}`;
    const s2 = `root => {${nl}  const x = ${lhs} + /"/.test("a");${nl}  VH_FILM.cue(1);${nl}  return { render(){} };${nl}}`;
    for (const s of [s1, s2]) {
      const masked = maskJS(s);
      assert.equal(masked.length, s.length);
      assert.ok(masked.includes('VH_FILM.cue(1)'), `maskJS swallowed live code in:\n${s}`);
      assert.equal(analyzeSceneSync(script, s).ok, false, 'scene-sync must catch live VH_FILM.cue(1)');
    }
  }, { runs: 80, label: 'CE-17-maskJS-nested-regex' });
});

test('CE-19 property: publishWriteRefusal enforces multiset [x] count on 发布文案.md & 审查.md', () => {
  forAll(arb.record({
    file: arb.oneOf('发布文案.md', '审查.md'),
    itemA: arb.cjk(3, 8),
    itemB: arb.cjk(3, 8),
  }), ({ file, itemA, itemB }) => {
    withTmp('ce19-pbt-', dir => {
      fs.writeFileSync(path.join(dir, file), `- [x] ${itemA}\n- [ ] ${itemB}\n`);
      const dupAttack = `- [x] ${itemA}\n- [x] ${itemA}\n`;
      assert.ok(publishWriteRefusal(dir, file, dupAttack) !== null, 'duplicating an existing [x] checkbox must be refused');
    });
  }, { runs: 30, label: 'CE-19-checkbox-multiset' });
});

test('CE-21 property: discoveryWindow never emits inverted intervals (from > to) or accepts 最近0天', () => {
  forAll(arb.record({
    daysAhead: arb.int(1, 30),
    span: arb.int(0, 15),
  }), ({ daysAhead, span }) => {
    const now = new Date(2026, 11, 6, 10, 0, 0).getTime();
    const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const d1 = new Date(now + daysAhead * 86400000);
    const d2 = new Date(now + (daysAhead + span) * 86400000);
    const wFuture = discoveryWindow(`${fmt(d1)} 至 ${fmt(d2)}`, now);
    assert.ok(wFuture === null || wFuture.from <= wFuture.to, `inverted window: ${JSON.stringify(wFuture)}`);
    assert.equal(discoveryWindow('最近0天', now), null);
    assert.equal(discoveryWindow('过去0周', now), null);

    // Local-day news published today at 07:00 local time must not be rejected as future
    const quote = '2026-12-06 Breaking release of open model weights with complete benchmark methodology details.';
    const cand = {
      kind: 'news', selectionReason: '重大发布具有清晰技术边界和实测结果',
      why: '官方公布完整评测方法和权重细节', outline: '先拆解架构变化再核对真实基准数据',
      evidence: [{ url: 'https://example.com/n', quote, supports: '给出具体发布日期与基准结果', eventDate: '2026-12-06', eventQuote: quote }],
    };
    const localMorning = new Date(2026, 11, 6, 7, 0, 0).getTime();
    assert.equal(assessDiscoveryCandidate(cand, { sources: ['https://example.com/n'], research: { pages: [{ url: 'https://example.com/n', body: quote }] }, now: localMorning }).ok, true);
  }, { runs: 40, label: 'CE-21-discovery-window' });
});

test('CE-22 property: breakLine never splits UTF-16 surrogate pairs; srtText never injects blank lines inside cues', () => {
  const emojis = ['🚀', '🔥', '🧠', '📊', '🌍', '🧪', '🎯'];
  forAll(arb.record({
    picks: arb.array(arb.oneOf(...emojis), 1, 6),
    maxW: arb.float(0.5, 4),
    a: arb.cjk(2, 8),
    b: arb.cjk(2, 8),
  }), ({ picks, maxW, a, b }) => {
    const lines = breakLine(picks.join(''), maxW);
    for (const line of lines) {
      assert.equal(line.isWellFormed(), true, `lone surrogate emitted in "${line}"`);
    }
    const rawText = `${a}\n\n${b}`;
    const subs = subtitleData(`const SUBS = ${JSON.stringify([{ s: 0, e: 2, t: rawText }])}; const DURATION = 2;`);
    const srt = srtText(subs).trim();
    const blocks = srt.split(/\n\n+/);
    assert.equal(blocks.length, 1, `blank line injected extra SRT block: ${JSON.stringify(srt)}`);
  }, { runs: 80, label: 'CE-22-surrogates-srt' });
});

test('CE-23 property: renderSettings & macMemoryAllowance return finite positive bounds; renderRequestError rejects --scenes 0', () => {
  forAll(arb.record({
    badCpu: arb.oneOf(NaN, 0, -4, Infinity, undefined),
    badWorker: arb.oneOf(0, -1024, NaN),
  }), ({ badCpu, badWorker }) => {
    const s = renderSettings({}, { cpus: badCpu, freeMemory: 8e9 });
    assert.ok(Number.isInteger(s.jobs) && s.jobs >= 1, `bad jobs=${s.jobs}`);
    const mem = macMemoryAllowance({
      status: 'known', sampleMs: 300, totalBytes: 16e9, pressure: 1, freeBytes: 4e9,
      fileBytes: 2e9, inactiveBytes: 2e9, speculativeBytes: 0, compressorBytes: 0, swapUsedBytes: 0,
      deltas: { swapins: 0, swapouts: 0, pageouts: 0 },
    }, 4e9, badWorker);
    assert.ok(mem.memory === null || (Number.isFinite(mem.memory) && mem.memory >= 1), `bad memory allowance: ${mem.memory}`);
    assert.ok(renderRequestError({ scenes: '0' }) !== null, '--scenes 0 must be rejected');
  }, { runs: 30, label: 'CE-23-budget-memory' });
});

test('CE-24 property: settledTimes/layoutTimes in [a,b); ref drops accurate; trashCacheBytes exact; fence numbering; checkpoint dup pending; queueRunner stop', async () => {
  forAll(arb.record({
    a: arb.float(0, 200),
    eps: arb.float(1e-6, 1e-3),
  }), ({ a, eps }) => {
    const b = a + eps;
    const st = settledTimes([[a, b]]);
    for (const t of st) assert.ok(t >= a && t < b, `settledTime ${t} outside [${a}, ${b})`);
    const lt = layoutTimes([[a, b]]);
    assert.ok(lt.length >= 1, 'layoutTimes must sample non-empty range');
    for (const item of lt) assert.ok(item.t >= a && item.t < b, `layoutTime ${item.t} outside [${a}, ${b})`);
  }, { runs: 100, label: 'CE-24-time-sampling' });

  // mergeIntoDescription distinguishes roomDropped vs capDropped
  const mr = mergeIntoDescription('a'.repeat(1995), [{ label: 'S', url: 'https://example.com/x' }], { limit: 2000, max: 20 });
  assert.equal(mr.capDropped, 0);
  assert.equal(mr.roomDropped, 1);

  // scriptNumberingIssue respects CommonMark fences (inline ```...``` does not toggle fence)
  assert.ok(scriptNumberingIssue('## S1\n1. 正常\n```inline```\n2、 被漏掉了\n') !== null);

  withTmp('ce24-pbt-', dir => {
    // trashCacheBytes counts frames once + .voice-edge accurately
    const tProj = path.join(dir, '.vh-trash', 'p1');
    fs.mkdirSync(path.join(tProj, 'out', 'frames'), { recursive: true });
    fs.mkdirSync(path.join(tProj, 'out', '.voice-edge'), { recursive: true });
    fs.writeFileSync(path.join(tProj, 'PROJECT.json'), '{}');
    fs.writeFileSync(path.join(tProj, 'out', 'frames', '00001.jpg'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(tProj, 'out', '.voice-edge', 'a.mp3'), Buffer.alloc(500));
    assert.equal(trashCacheBytes(dir), 1500);

    // readCheckpoint rejects duplicate pending tool_call IDs
    fs.mkdirSync(path.join(dir, 'out', '.vh-tasks', 't1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'out', '.vh-tasks', 't1', 'checkpoint.json'), JSON.stringify({
      schemaVersion: 1, taskId: 't1', savedAt: new Date().toISOString(), status: 'running', step: 1,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ] },
      ],
      pending: [
        { call: { id: 'c1', function: { name: 'read_file', arguments: '{}' } }, status: 'planned' },
        { call: { id: 'c1', function: { name: 'read_file', arguments: '{}' } }, status: 'executing' },
      ],
    }));
    assert.throws(() => readCheckpoint(dir, 't1'), /不匹配|检查点/);
  });

  // queue-runner stop() during async inspectProject never launches next item
  let started = 0;
  let resolveInspect;
  const runner = createQueueRunner({
    root: '.',
    readQueue: () => ({ items: [{ id: '1', topic: 't1', project: 'p1' }, { id: '2', topic: 't2' }] }),
    isBusy: () => false,
    inspectProject: () => new Promise(r => { resolveInspect = r; }),
    acquireLock: () => ({ release() {} }),
    startItem: () => { started++; return { project: 'p2' }; },
    intervalMs: 60_000,
  });
  const tickPromise = runner.start();
  // Wait microtask until inspectProject is pending
  await Promise.resolve();
  runner.stop({ reason: 'manual' });
  resolveInspect?.({ status: 'completed', delivered: true });
  await tickPromise;
  assert.equal(started, 0, 'stop() during async inspectProject must prevent starting next item');
});
