/* Shared, pure layout policy. DOM relationships are observed, never guessed
 * from overlap area. Call only with boxes from ONE rendered frame. */
export const LAYOUT_POLICY_VERSION = 3;

export function mergeLayoutFindings(findings) {
  const merged = new Map();
  for (const f of findings) {
    const key = [f.scene, f.kind, f.element, f.other].join('|');
    if (!merged.has(key)) merged.set(key, f);
  }
  return [...merged.values()];
}

export function settledTimes(ranges) {
  return ranges.flatMap(([a, b]) => [a + (b - a) * .55, a + (b - a) * .85].map(raw => {
    const rounded = +raw.toFixed(5);
    return b > a ? (rounded >= b ? raw : rounded < a ? raw : rounded) : rounded;
  }));
}

export function activeLayoutFrame(frame, scene) {
  const current = row => !row.scene || row.scene === scene;
  return { ...frame, texts: frame.texts.filter(current), components: frame.components.filter(current),
    decorations: (frame.decorations || []).filter(current) };
}

export function sceneSubjectCount(frame, scene, { singleScene = false } = {}) {
  const belongs = row => row.scene === scene || singleScene && !frame.declaredScenes && !row.scene;
  return [...frame.texts, ...frame.components, ...(frame.media || [])].filter(belongs).length;
}

export function textOverlaps(boxes, { minX = 12, minY = 8 } = {}) {
  const out = [];
  boxes = boxes.map(b => ({ ...b, x: Math.round(b.x), y: Math.round(b.y),
    right: Math.round(b.right ?? b.x + b.w), bottom: Math.round(b.bottom ?? b.y + b.h) }));
  const sweep = boxes.length >= 16 && Number.isFinite(minY) && boxes.every(({ x, y, right, bottom }) =>
    Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(right) && Number.isFinite(bottom));
  const order = sweep ? boxes.map((_, i) => i).sort((i, j) => boxes[i].y - boxes[j].y) : null;
  for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
    const first = order ? order[a] : a, second = order ? order[b] : b;
    // No later top can overlap the current bottom by more than minY.
    if (order && boxes[first].bottom - boxes[second].y <= minY) break;
    const i = Math.min(first, second), j = Math.max(first, second);
    const p = boxes[i], q = boxes[j];
    if (p.scene && q.scene && p.scene !== q.scene) continue;
    if (p.overlapGroup && p.overlapGroup === q.overlapGroup) continue;
    // Same DOM element wrapping normally (or <br> lines): CJK serif ascent+descent
    // rects can exceed CSS line-height (e.g. Songti SC ~1.4em at line-height:1.1)
    // without actual glyph overlap. Still flag genuinely crushed line-height (<0.85em).
    if (p.owner && p.owner === q.owner && Number.isFinite(p.size) && Number.isFinite(q.size) &&
        Math.abs(p.y - q.y) >= Math.min(p.size, q.size) * 0.85) continue;
    const ox = Math.min(p.right, q.right) - Math.max(p.x, q.x);
    const oy = Math.min(p.bottom, q.bottom) - Math.max(p.y, q.y);
    if (ox <= minX || oy <= minY) continue;
    out.push({ i, j, p, q, ox, oy, area: ox * oy });
  }
  // Preserve the original pair order on ties, including the direction of p/q.
  return out.sort((a, b) => b.area - a.area || a.i - b.i || a.j - b.j)
    .map(({ p, q, ox, oy, area }) => ({ p, q, ox, oy, area }));
}

export function layoutFindings(frame) {
  const { width: W, height: H, safeBottom = H, texts = [], components = [] } = frame;
  if (![W, H, safeBottom].every(Number.isFinite) || W <= 0 || H <= 0) throw new Error('无有效画布尺寸，不能判定布局');
  const findings = [];
  const add = (kind, a, msg, more = {}) => findings.push({ kind, scene: a.scene, element: a.id, text: a.text || '', msg, ...more });
  for (const a of texts) {
    if (a.clipped) add('text-overflow', a, `「${a.text || a.id}」被容器裁切`);
    if (a.x < -2 || a.y < -2 || a.x + a.w > W + 2 || a.y + a.h > H + 2)
      add('out-of-canvas', a, `「${a.text || a.id}」越出画布`);
    if (a.y + a.h > safeBottom + 2 && a.y < H)
      add('into-subtitle', a, `「${a.text || a.id}」进入字幕/正文安全区底线 ${Math.round(safeBottom)}px`, { bottom: Math.round(a.y + a.h), safe: Math.round(safeBottom) });
  }
  for (const a of components) {
    if (a.clipped) add('text-overflow', a, `「${a.text || a.id}」被容器裁切`);
    if (a.x < -2 || a.y < -2 || a.x + a.w > W + 2 || a.y + a.h > H + 2)
      add('out-of-canvas', a, `「${a.text || a.id}」越出画布`);
    if (a.y + a.h > safeBottom + 2 && a.y < H)
      add('into-subtitle', a, `「${a.text || a.id}」进入字幕/正文安全区底线 ${Math.round(safeBottom)}px`, { bottom: Math.round(a.y + a.h), safe: Math.round(safeBottom) });
  }
  for (const hit of textOverlaps(texts)) add('text-overlap', hit.p,
    `「${hit.p.text}」与「${hit.q.text}」文字重叠（${Math.round(hit.ox)}×${Math.round(hit.oy)}px）`, { other: hit.q.id });
  const decorations = frame.decorations || [];
  if (decorations.length && texts.length) {
    const decoRights = decorations.map(d => d.x + d.w);
    const decoBottoms = decorations.map(d => d.y + d.h);
    const decoPrefixes = decorations.map(d => d.id + '/');
    for (let ti = 0; ti < texts.length; ti++) {
      const tx = texts[ti], txRight = tx.x + tx.w, txBottom = tx.y + tx.h;
      for (let di = 0; di < decorations.length; di++) {
        const d = decorations[di];
        const oy = Math.min(txBottom, decoBottoms[di]) - Math.max(tx.y, d.y);
        if (oy <= 6) continue;
        const ox = Math.min(txRight, decoRights[di]) - Math.max(tx.x, d.x);
        if (ox <= 6) continue;
        if (tx.scene && d.scene && tx.scene !== d.scene || tx.owner === d.id || tx.owner?.startsWith(decoPrefixes[di]) ||
            tx.overlapGroup && tx.overlapGroup === d.overlapGroup) continue;
        const inside = tx.x >= d.x - 1 && tx.y >= d.y - 1 && txRight <= decoRights[di] + 1 && txBottom <= decoBottoms[di] + 1;
        if (!inside) add('text-on-frame', tx, `「${tx.text}」跨过独立装饰框边线`, { other: d.id });
      }
    }
  }
  if (components.length >= 2) {
    const ancestorSets = components.map(c => c.ancestors?.length > 3 ? new Set(c.ancestors) : null);
    const hasAncestor = (idx, id) => ancestorSets[idx] ? ancestorSets[idx].has(id) : components[idx].ancestors.includes(id);
    const useSweep = components.length >= 16 && components.every(c => Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.w) && Number.isFinite(c.h));
    if (useSweep) {
      const compBottoms = components.map(c => c.y + c.h);
      const compRights = components.map(c => c.x + c.w);
      const order = components.map((_, i) => i).sort((i, j) => components[i].y - components[j].y);
      const hits = [];
      for (let aIdx = 0; aIdx < order.length; aIdx++) {
        const first = order[aIdx], firstBottom = compBottoms[first];
        for (let bIdx = aIdx + 1; bIdx < order.length; bIdx++) {
          const second = order[bIdx];
          if (firstBottom - components[second].y <= 8) break;
          const i = first < second ? first : second, j = first < second ? second : first;
          const a = components[i], b = components[j];
          const ox = Math.min(compRights[i], compRights[j]) - Math.max(a.x, b.x);
          if (ox <= 8) continue;
          const oy = Math.min(compBottoms[i], compBottoms[j]) - Math.max(a.y, b.y);
          if (oy <= 8) continue;
          if (a.scene && b.scene && a.scene !== b.scene || hasAncestor(i, b.id) || hasAncestor(j, a.id) ||
              a.overlapGroup && a.overlapGroup === b.overlapGroup) continue;
          hits.push({ i, j, a, b, ox, oy });
        }
      }
      hits.sort((u, v) => u.i - v.i || u.j - v.j);
      for (const { a, b, ox, oy } of hits) add('component-overlap', a,
        `组件「${a.text || a.id}」与「${b.text || b.id}」重叠（${Math.round(ox)}×${Math.round(oy)}px）`, { other: b.id });
    } else {
      for (let i = 0; i < components.length; i++) for (let j = i + 1; j < components.length; j++) {
        const a = components[i], b = components[j];
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (oy <= 8) continue;
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        if (ox <= 8) continue;
        if (a.scene && b.scene && a.scene !== b.scene || hasAncestor(i, b.id) || hasAncestor(j, a.id) ||
            a.overlapGroup && a.overlapGroup === b.overlapGroup) continue;
        add('component-overlap', a,
          `组件「${a.text || a.id}」与「${b.text || b.id}」重叠（${Math.round(ox)}×${Math.round(oy)}px）`, { other: b.id });
      }
    }
  }
  return findings;
}

/* Bounded deterministic probes; no promise of exhaustive frame coverage. Add
 * cue edges because scene-wide percentages miss later reveals. */
export function layoutTimes(ranges, cues = [], { step = 2 } = {}) {
  if (!Number.isFinite(step) || step <= 0) throw new Error('采样间隔必须大于 0');
  // Index all cue edges once; a scene only needs edges within its own range.
  const edges = cues.flatMap(cue => [cue.s - .05, cue.s + .05, cue.e - .05])
    .filter(t => !Number.isNaN(Number(t))).sort((a, b) => a - b);
  return ranges.flatMap(([a, b], i) => {
    if (!Number.isFinite(a + b) || b <= a) throw new Error('没有有效场景采样区间');
    const dur = b - a, values = [a + Math.min(.15, dur / 4), a + Math.min(.6, dur / 3),
      a + Math.min(2.8, dur * .35), a + dur * .55, a + dur * .85, b - Math.min(.05, dur / 4)];
    for (let t = a + step; t < b && values.length < 1000; t += step) values.push(t);
    let lo = 0, hi = edges.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (edges[mid] <= a) lo = mid + 1;
      else hi = mid;
    }
    for (let j = lo; j < edges.length && edges[j] < b; j++) values.push(edges[j]);
    const pts = [...new Set(values.filter(t => t > a && t < b).map(t => +t.toFixed(5)).filter(t => t > a && t < b))].sort((x, y) => x - y);
    if (!pts.length) pts.push((a + b) / 2);
    return pts.map(t => ({ scene: i + 1, t }));
  });
}
