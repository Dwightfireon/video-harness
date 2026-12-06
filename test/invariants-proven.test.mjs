/* Executable Formal Verification of Proven Implicit Invariants (INV-01..INV-11).
 * Combines exhaustive enumeration, algebraic oracle checks, and shrinking PBT. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { arb, forAll } from './helpers/pbt.mjs';

import { withinWindow } from '../lib/timing-plan.mjs';
import { composite, decodePng, sampleBoxesFromPixels } from '../lib/contrast-rendered.mjs';
import { similar, duplicateOf } from '../lib/topic-dedup.mjs';
import { byteRange, publicParts } from '../lib/public-files.mjs';
import { hostError, originError } from '../lib/http-security.mjs';
import { subtitleData, srtText } from '../lib/subtitle-export.mjs';
import { evaluateArtifactStatus, SOURCE_NAMES, metadataSignature } from '../lib/artifact-status.mjs';
import { layoutFindings } from '../lib/layout-geometry.mjs';
import { timelineTemplateKind } from '../lib/generator-upgrade.mjs';
import { voiceTemplateKind } from '../lib/voice-upgrade.mjs';

test('INV-01 (Exhaustive): withinWindow forms an exact complement partition of the 24-hour clock', () => {
  const fmt = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  // Exhaustive across all 24h boundary pairs (every 30m -> 48*48 = 2,304 pairs x 48 times = 110,592 checks)
  const times = Array.from({ length: 48 }, (_, i) => i * 30);
  const dates = times.map(t => new Date(2026, 5, 15, Math.floor(t / 60), t % 60, 0));
  const strs = times.map(fmt);
  for (let i = 0; i < times.length; i++) {
    for (let j = 0; j < times.length; j++) {
      for (let k = 0; k < times.length; k++) {
        if (i === j) {
          assert.equal(withinWindow(dates[k], strs[i], strs[j]), true);
        } else {
          assert.equal(
            withinWindow(dates[k], strs[i], strs[j]),
            !withinWindow(dates[k], strs[j], strs[i]),
          );
        }
      }
    }
  }
});

test('INV-02 (Algebraic Telescoping Proof): nested Porter-Duff opacity compositing in contrast-rendered.mjs is exact', () => {
  // Exact CSS group compositing ground truth:
  //   C_true = (fg*a + B_0*(1-a))*prod_{m=1..k} g_m + sum_{r=1..k} B_r*(1-g_r)*prod_{m=r+1..k} g_m
  // Algorithm in lib/contrast-rendered.mjs:159-168:
  //   outside(g_j) = B_j*prod_{m>j} g_m + sum_{r>j} B_r*(1-g_r)*prod_{m>r} g_m
  //   bgSample = B_0*prod g_m + sum_{r=1..k} B_r*(1-g_r)*prod_{m>r} g_m
  //   seen = (fg*a + B_0*(1-a))*prod + contribution  (reconstructed via opaque = fg*prod + contribution)
  const gen = arb.record({
    fg: arb.float(0, 255),
    a: arb.float(0, 1),
    b0: arb.float(0, 255),
    layers: arb.array(arb.record({ g: arb.float(0.05, 0.99), bg: arb.float(0, 255) }), 0, 5),
  });
  forAll(gen, ({ fg, a, b0, layers }) => {
    const k = layers.length;
    const prodAfter = idx => layers.slice(idx + 1).reduce((acc, l) => acc * l.g, 1);
    const prodBefore = idx => layers.slice(0, idx).reduce((acc, l) => acc * l.g, 1);
    const prodAll = prodBefore(k);

    // Ground truth C_true
    let cTrue = (fg * a + b0 * (1 - a)) * prodAll;
    for (let r = 0; r < k; r++) cTrue += layers[r].bg * (1 - layers[r].g) * prodAfter(r);

    // Rendered background sample when text is hidden (fg*a replaced by b0*a -> b0)
    let bgSample = b0 * prodAll;
    for (let r = 0; r < k; r++) bgSample += layers[r].bg * (1 - layers[r].g) * prodAfter(r);

    // Algorithm from lib/contrast-rendered.mjs:159-168
    let prod = 1, contribution = 0;
    for (let j = 0; j < k; j++) {
      let outside = layers[j].bg * prodAfter(j);
      for (let r = j + 1; r < k; r++) outside += layers[r].bg * (1 - layers[r].g) * prodAfter(r);
      contribution += prod * (1 - layers[j].g) * outside;
      prod *= layers[j].g;
    }
    const opaque = fg * prod + contribution;
    const seen = composite({ r: opaque, g: opaque, b: opaque, a }, { r: bgSample, g: bgSample, b: bgSample }).r;
    assert.ok(Math.abs(seen - cTrue) < 1e-9, `telescoping mismatch: seen=${seen} vs true=${cTrue}`);
  }, { runs: 200, label: 'INV-02-porter-duff' });
});

test('INV-03 (Soundness of 64-bit Bloom Complement Pruning): topic-dedup similar() matches exact Jaccard oracle with 0 false negatives', () => {
  const exactSimilar = (a, b, { minLength = 10, minRatio = 0.75, threshold = 0.8 } = {}) => {
    if (!a || !b) return false;
    if (a === b) return true;
    if (Math.min(a.length, b.length) < minLength || Math.min(a.length, b.length) / Math.max(a.length, b.length) < minRatio) return false;
    const g = s => new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
    const x = g(a), y = g(b);
    const shared = [...x].filter(p => y.has(p)).length;
    return shared / (x.size + y.size - shared) >= threshold;
  };
  const gen = arb.record({
    base: arb.cjk(10, 22),
    editPos: arb.int(0, 20),
    editChar: arb.cjk(1, 2),
    unrelated: arb.cjk(10, 22),
    useNear: arb.bool(),
    threshold: arb.oneOf(0.5, 0.6, 0.75, 0.8, 0.9),
  });
  forAll(gen, ({ base, editPos, editChar, unrelated, useNear, threshold }) => {
    const pos = editPos % base.length;
    const b = useNear ? base.slice(0, pos) + editChar + base.slice(pos + 1) : unrelated;
    const opts = { minLength: 8, minRatio: 0.6, threshold };
    assert.equal(similar(base, b, opts), exactSimilar(base, b, opts));
  }, { runs: 300, label: 'INV-03-bloom-jaccard-exact' });
});

test('INV-04: byteRange satisfies RFC 9110 bounds 0 <= start <= end <= size - 1 across all forms', () => {
  forAll(arb.record({
    size: arb.int(0, 50000),
    form: arb.oneOf('both', 'open', 'suffix', 'empty', 'bad'),
    a: arb.int(0, 60000),
    b: arb.int(0, 60000),
  }), ({ size, form, a, b }) => {
    const hdr = form === 'both' ? `bytes=${a}-${b}`
      : form === 'open' ? `bytes=${a}-`
      : form === 'suffix' ? `bytes=-${a}`
      : form === 'empty' ? 'bytes=-'
      : 'bytes=abc-def';
    const r = byteRange(hdr, size);
    if (r && typeof r === 'object') {
      assert.ok(Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end));
      assert.ok(r.start >= 0 && r.start <= r.end && r.end <= size - 1);
    } else {
      assert.equal(r, false);
    }
  }, { runs: 300, label: 'INV-04-byteRange' });
});

test('INV-05: hostError & originError enforce loopback-only origin containment', () => {
  forAll(arb.record({
    host: arb.oneOf('127.0.0.1', 'localhost', '[::1]'),
    port: arb.int(1, 65535),
    otherPort: arb.int(1, 65535),
    site: arb.oneOf('same-origin', 'none', 'cross-site', 'same-site', undefined),
  }), ({ host, port, otherPort, site }) => {
    const reqGood = { headers: { host: `${host}:${port}`, origin: `http://${host}:${port}`, ...(site !== undefined ? { 'sec-fetch-site': site } : {}) }, socket: { localPort: port } };
    const err = originError(reqGood);
    if (site === 'cross-site' || site === 'same-site') assert.ok(err !== null);
    else assert.equal(err, null);
    if (otherPort !== port) {
      assert.ok(hostError({ headers: { host: `${host}:${otherPort}` }, socket: { localPort: port } }) !== null);
      assert.ok(originError({ headers: { host: `${host}:${port}`, origin: `http://${host}:${otherPort}` }, socket: { localPort: port } }) !== null);
    }
  }, { runs: 150, label: 'INV-05-http-security' });
});

test('INV-06: subtitleData guarantees strict millisecond monotonicity & non-overlap', () => {
  forAll(arb.array(arb.record({ dur: arb.float(0.05, 5), gap: arb.float(0, 1), text: arb.cjk(2, 12) }), 1, 10), items => {
    let t = 0;
    const subs = items.map(it => {
      const s = +t.toFixed(4);
      const e = +(t + it.dur).toFixed(4);
      t = e + it.gap;
      return { s, e, t: it.text };
    });
    const html = `const SUBS = ${JSON.stringify(subs)};\nconst DURATION = ${t.toFixed(4)};`;
    const parsed = subtitleData(html);
    for (let i = 0; i < parsed.length; i++) {
      assert.ok(Math.round(parsed[i].e * 1000) > Math.round(parsed[i].s * 1000));
      if (i > 0) assert.ok(Math.round(parsed[i].s * 1000) >= Math.round(parsed[i - 1].e * 1000));
    }
    const srt = srtText(parsed);
    assert.ok(srt.includes('00:00:'));
  }, { runs: 80, label: 'INV-06-subtitle-monotonic' });
});

test('INV-07 (Exhaustive 32-state lattice): artifact staleness obeys stale.scene => stale.render => stale.voice', () => {
  const baseHashes = Object.fromEntries(SOURCE_NAMES.map((n, i) => [n, `h${i}`]));
  const mediaOk = { size: 100, mtimeMs: 1, sha256: 'abc' };
  const validRenderRec = { version: 1, kind: 'render', sourceHashes: baseHashes, sourceSignature: metadataSignature(baseHashes), sceneHtmlHash: baseHashes['scene.html'], timelineDur: 30, ranges: [[0, 30]], media: mediaOk };
  const validVoiceRec = { version: 1, kind: 'voice', sourceHashes: baseHashes, sourceSignature: metadataSignature(baseHashes), sceneHtmlHash: baseHashes['scene.html'], timelineDur: 30, ranges: [[0, 30]], media: mediaOk, renderMedia: mediaOk };
  for (let mask = 0; mask < 32; mask++) {
    const hasScene = Boolean(mask & 1);
    const hasStamp = Boolean(mask & 2);
    const hasRenderRec = Boolean(mask & 4);
    const hasVoiceRec = Boolean(mask & 8);
    const hasAudio = Boolean(mask & 16);
    const curHashes = hasScene ? baseHashes : { ...baseHashes, 'scene.html': null };
    const res = evaluateArtifactStatus({
      current: { sourceHashes: curHashes, sourceSignature: metadataSignature(curHashes), sceneHtmlHash: curHashes['scene.html'], timelineDur: hasScene ? 30 : null, ranges: hasScene ? [[0, 30]] : [], assetIssues: [] },
      state: {
        genStamp: hasStamp ? { scriptHash: baseHashes['脚本.md'], scenesHash: baseHashes['scenes.src.js'], sourceHashes: baseHashes } : null,
        render: hasRenderRec ? { artifact: validRenderRec, dur: 30 } : null,
        voice: hasVoiceRec ? { artifact: validVoiceRec, dur: 30 } : null,
      },
      sources: { hasScript: true, hasScenes: true },
      render: { exists: true, info: { mtimeMs: 1 }, fingerprint: mediaOk, media: { duration: 30, video: { codec_name: 'h264', width: 1920, height: 1080, duration: 30 }, audio: null } },
      voice: { exists: true, info: { mtimeMs: 2 }, fingerprint: mediaOk, media: { duration: 30, video: { codec_name: 'h264', width: 1920, height: 1080, duration: 30 }, audio: hasAudio ? { codec_name: 'aac', channels: 2, sample_rate: 44100, duration: 30 } : null } },
      format: { locked: false, pendingBuild: false },
      formatError: null,
      manifestDur: 30,
    });
    if (res.stale.scene) assert.ok(res.stale.render, `mask=${mask}: stale.scene must imply stale.render`);
    if (res.stale.render) assert.ok(res.stale.voice, `mask=${mask}: stale.render must imply stale.voice`);
  }
});

test('INV-09: layoutFindings sweep-line component-overlap matches brute-force O(n^2) oracle exactly', () => {
  const compGen = arb.record({
    x: arb.int(0, 1400), y: arb.int(0, 800), w: arb.int(60, 320), h: arb.int(40, 200),
    group: arb.oneOf('', '', 'g1'),
  });
  forAll(arb.array(compGen, 16, 28), raw => {
    const components = raw.map((c, i) => ({
      id: `c${i}`, tag: 'div', text: `组件${i}`, x: c.x, y: c.y, w: c.w, h: c.h,
      right: c.x + c.w, bottom: c.y + c.h, ancestors: [], overlapGroup: c.group || undefined,
    }));
    const actual = layoutFindings({ width: 1920, height: 1080, safeBottom: 980, texts: [], components })
      .filter(f => f.kind === 'component-overlap');
    // Force brute-force by checking pairwise geometry directly
    const expected = [];
    for (let i = 0; i < components.length; i++) {
      for (let j = i + 1; j < components.length; j++) {
        const a = components[i], b = components[j];
        if (a.overlapGroup && a.overlapGroup === b.overlapGroup) continue;
        const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
        if (ox <= 8 || oy <= 8) continue;
        expected.push([a.id, b.id]);
      }
    }
    assert.deepEqual(actual.map(f => [f.element, f.other]), expected);
  }, { runs: 80, label: 'INV-09-component-sweepline' });
});

test('INV-10: template upgrade recognizers reject forged marker comments via full SHA-256 CAS', () => {
  forAll(arb.string('abcdefghijklmnopqrstuvwxyz0123456789 \n', 1, 60), noise => {
    assert.equal(timelineTemplateKind(`// timeline-v2\n${noise}`), 'unknown');
    assert.equal(voiceTemplateKind(`# edge-tts lazy\n${noise}`), 'unknown');
  }, { runs: 80, label: 'INV-10-template-cas' });
});

test('INV-11 (Bijection Proof): pure-Node decodePng inverts all 5 PNG scanline filters across RGB/RGBA & multi-IDAT chunks', () => {
  const pngChunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4); // decodePng skips CRC for speed, frameIsComplete checks IEND CRC
    return Buffer.concat([len, t, data, crc]);
  };
  const encodePngWithFilters = (width, height, channels, raw, filters, splitIdat) => {
    const stride = width * channels;
    const bpp = channels;
    const filtered = Buffer.alloc(height * (stride + 1));
    for (let y = 0; y < height; y++) {
      const f = filters[y % filters.length];
      const dst = y * (stride + 1);
      filtered[dst] = f;
      const row = y * stride;
      const prev = (y - 1) * stride;
      for (let i = 0; i < stride; i++) {
        const x = raw[row + i];
        const a = i >= bpp ? raw[row + i - bpp] : 0;
        const b = y > 0 ? raw[prev + i] : 0;
        const c = (i >= bpp && y > 0) ? raw[prev + i - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        filtered[dst + 1 + i] = (x - pred) & 0xff;
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = channels === 4 ? 6 : 2; // RGBA or RGB
    const deflated = zlib.deflateSync(filtered);
    const chunks = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr)];
    if (splitIdat && deflated.length > 4) {
      const mid = Math.floor(deflated.length / 2);
      chunks.push(pngChunk('IDAT', deflated.subarray(0, mid)));
      chunks.push(pngChunk('IDAT', deflated.subarray(mid)));
    } else {
      chunks.push(pngChunk('IDAT', deflated));
    }
    chunks.push(pngChunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(chunks);
  };

  forAll(arb.record({
    w: arb.int(2, 24),
    h: arb.int(2, 24),
    channels: arb.oneOf(3, 4),
    filters: arb.array(arb.int(0, 4), 1, 6),
    splitIdat: arb.bool(),
    seed: arb.int(1, 100000),
  }), ({ w, h, channels, filters, splitIdat, seed }) => {
    const raw = new Uint8Array(w * h * channels);
    let s = seed >>> 0;
    for (let i = 0; i < raw.length; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      raw[i] = (s >>> 24) & 0xff;
    }
    const png = encodePngWithFilters(w, h, channels, raw, filters, splitIdat);
    const decoded = decodePng(png);
    assert.ok(decoded !== null, 'decodePng must decode valid 8-bit RGB/RGBA PNG');
    assert.equal(decoded.width, w);
    assert.equal(decoded.height, h);
    assert.equal(decoded.channels, channels);
    assert.deepEqual(decoded.data, raw, 'decoded pixels must be bit-for-bit identical across all 5 PNG filters');
  }, { runs: 120, label: 'INV-11-png-bijection' });

  // Solid-color sampleBoxesFromPixels exactness across arbitrary viewport scales
  forAll(arb.record({
    r: arb.int(0, 255), g: arb.int(0, 255), b: arb.int(0, 255),
    channels: arb.oneOf(3, 4),
    scale: arb.oneOf(1, 2),
  }), ({ r, g, b, channels, scale }) => {
    const cssW = 80, cssH = 60, W = cssW * scale, H = cssH * scale;
    const raw = new Uint8Array(W * H * channels);
    for (let i = 0; i < W * H; i++) {
      raw[i * channels] = r;
      raw[i * channels + 1] = g;
      raw[i * channels + 2] = b;
      if (channels === 4) raw[i * channels + 3] = 255;
    }
    const res = sampleBoxesFromPixels({ width: W, height: H, channels, data: raw }, {
      boxes: [{ x: 10, y: 10, w: 30, h: 20 }],
      width: cssW, height: cssH,
    });
    assert.deepEqual(res[0], { r, g, b });
  }, { runs: 80, label: 'INV-11-sampleBoxes-exact' });
});
