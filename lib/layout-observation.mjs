/* Passed directly to page.evaluate. Keep self-contained: all entry points
 * observe the same text nodes, ancestor visibility, clips and component roles. */
export function collectLayoutFrame() {
  const width = window.W, height = window.H;
  if (![width, height].every(n => Number.isFinite(n) && n > 0 && n <= 8192)) throw new Error('画布 W/H 无效');
  // Everything below observes one rendered frame. Never carry DOM/style
  // observations across renderAt calls, which can move or replace elements.
  const scenes = new Map([...document.querySelectorAll('.scene')].map((root, i) => [root, i + 1]));
  let safeBottom = height;
  const subs = document.getElementById('subs') || document.getElementById('subbox');
  if (subs) { const r = subs.getBoundingClientRect(); if (r.height > 0 && r.top > height * .5) safeBottom = Math.min(safeBottom, r.top - 8); }
  if (typeof window.VH_UI?.safeArea === 'function') {
    const bottom = window.VH_UI.safeArea().bottom;
    if (Number.isFinite(bottom) && bottom > height * .4 && bottom <= height) safeBottom = Math.min(safeBottom, bottom);
  }
  const texts = [], components = [], decorations = [], media = [];
  const docEl = document.documentElement, body = document.body;
  if (!body) return { width, height, safeBottom, texts, components, decorations, media, declaredScenes: scenes.size };

  const transparent = color => color === 'transparent' || /^rgba\([^)]*,\s*0(?:\.0*)?\s*\)$/.test(color);
  const isClipOverflow = ov => ov === 'hidden' || ov === 'clip' || ov === 'scroll' || ov === 'auto';
  const box = r => ({ x: r.x, y: r.y, w: r.width, h: r.height });

  // Validate root visibility and opacity once instead of per element.
  const docStyle = getComputedStyle(docEl), docAlpha = +docStyle.opacity;
  if (docStyle.display === 'none' || docStyle.visibility !== 'visible' || docAlpha <= 0) {
    return { width, height, safeBottom, texts, components, decorations, media, declaredScenes: scenes.size };
  }
  const bodyStyle = getComputedStyle(body), bodyAlpha = +bodyStyle.opacity;
  if (bodyStyle.display === 'none' || bodyStyle.visibility !== 'visible' || bodyAlpha <= 0) {
    return { width, height, safeBottom, texts, components, decorations, media, declaredScenes: scenes.size };
  }
  const rootOpacity = docAlpha * bodyAlpha;
  const rootOpacityGroups = [];
  if (bodyAlpha < 1) rootOpacityGroups.push({ id: 'body/', opacity: bodyAlpha });
  if (docAlpha < 1) rootOpacityGroups.push({ id: 'html', opacity: docAlpha });

  const range = document.createRange();
  // Top-down DFS in exact document order: prunes inactive scenes and hidden
  // subtrees in O(1) while propagating identity, scene, opacity, ancestors
  // and clipping containers without re-walking parent chains per node.
  const walk = (parent, parentId, scene, opacity, opacityGroups, ancestors, clipAncestors) => {
    const children = parent.children;
    for (let idx = 0; idx < children.length; idx++) {
      const el = children[idx];
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE') continue;
      const elId = el.id;
      if (elId === 'subs' || elId === 'subbox' || elId === 'bar') continue;
      let trimmedText = null;
      const getTrimmedText = () => {
        if (trimmedText === null) trimmedText = el.textContent.trim();
        return trimmedText;
      };
      if (el.getAttribute('data-vh-role') === 'decoration' && !getTrimmedText()) continue;

      const s = getComputedStyle(el);
      const alpha = +s.opacity;
      if (s.display === 'none' || s.visibility !== 'visible' || alpha <= 0) continue;

      const id = parentId + '/' + idx;
      const curScene = scenes.get(el) ?? scene;
      const curOpacity = opacity * alpha;
      const curOpacityGroups = alpha < 1 ? [{ id, opacity: alpha }, ...opacityGroups] : opacityGroups;
      const clipX = isClipOverflow(s.overflowX), clipY = isClipOverflow(s.overflowY);
      const clipNode = (clipX || clipY) ? { el, x: clipX, y: clipY, rect: null } : null;
      const curClips = clipNode ? [clipNode, ...clipAncestors] : clipAncestors;
      const overlapGroup = el.getAttribute('data-vh-overlap') || null;

      let elRect = null;
      const getRect = () => {
        if (elRect === null) elRect = clipNode?.rect ?? el.getBoundingClientRect();
        if (clipNode && clipNode.rect === null) clipNode.rect = elRect;
        return elRect;
      };

      const fontSize = parseFloat(s.fontSize);
      if (fontSize > 0 && !transparent(s.color) && !transparent(s.webkitTextFillColor)) {
        const nodes = el.childNodes;
        for (let n = 0; n < nodes.length; n++) {
          const node = nodes[n];
          if (node.nodeType !== Node.TEXT_NODE) continue;
          const textTrim = node.textContent.trim();
          if (!textTrim) continue;
          range.selectNodeContents(node);
          const rectsList = range.getClientRects();
          const textSlice = textTrim.slice(0, 60);
          const weight = +s.fontWeight;
          const color = s.color;
          for (let line = 0; line < rectsList.length; line++) {
            const rr = rectsList[line];
            if (rr.width < 1 || rr.height < 1) continue;
            let clipped = false;
            for (let c = 0; c < curClips.length; c++) {
              const ca = curClips[c];
              const pr = ca.rect || (ca.rect = ca.el.getBoundingClientRect());
              if ((ca.x && (rr.left < pr.left - 2 || rr.right > pr.right + 2)) ||
                  (ca.y && (rr.top < pr.top - 2 || rr.bottom > pr.bottom + 2))) {
                clipped = true;
                break;
              }
            }
            texts.push({ ...box(rr), id: `${id}/text${n}/line${line}`, scene: curScene, owner: id, text: textSlice,
              color, size: fontSize, weight, opacity: curOpacity, opacityGroups: curOpacityGroups, clipped, overlapGroup });
          }
        }
      }

      const isMedia = tag === 'IMG' || tag === 'VIDEO' || tag === 'SVG' || tag === 'CANVAS';
      const hasBorder = parseFloat(s.borderTopWidth) > 0 || parseFloat(s.borderLeftWidth) > 0;
      const hasBg = !transparent(s.backgroundColor);
      const declared = el.hasAttribute('data-vh-component');
      if (isMedia || hasBorder || hasBg || declared) {
        const r = getRect();
        const bigEnough = r.width > 8 && r.height > 8;
        if (isMedia && bigEnough) media.push({ id, scene: curScene });
        const fullBleed = r.width >= width - 6 && r.height >= height - 6;
        if (!fullBleed && bigEnough) {
          if (hasBorder && !getTrimmedText()) {
            decorations.push({ ...box(r), id, scene: curScene, overlapGroup });
          }
          const panel = el.children.length > 0 && (hasBg || hasBorder) && !!getTrimmedText();
          if ((isMedia || panel || declared) && elId !== 'stage' && !el.classList.contains('scene')) {
            components.push({
              ...box(r), id, scene: curScene,
              text: el.getAttribute('data-vh-component') || getTrimmedText().slice(0, 24),
              ancestors, overlapGroup,
            });
          }
        }
      }

      if (el.children.length > 0) {
        walk(el, id, curScene, curOpacity, curOpacityGroups, [id, ...ancestors], curClips);
      }
    }
  };

  walk(body, 'body', 0, rootOpacity, rootOpacityGroups, [], []);
  return { width, height, safeBottom, texts, components, decorations, media, declaredScenes: scenes.size };
}

/* Serialize the exact observer, not a second implementation. Each renderAt is
 * awaited before measuring; batching only removes Node↔browser round trips. */
export const LAYOUT_BATCH_SOURCE = `async probes => {
  const collect = (${collectLayoutFrame.toString()});
  const result = [];
  for (const probe of probes) {
    await window.renderAt(probe.t);
    result.push({ ...probe, frame: collect() });
  }
  return result;
}`;
// Playwright treats a string as an expression, not an automatically invoked
// function with its argument. Compile only this trusted, module-owned source.
export const observeLayoutBatch = new Function('return (' + LAYOUT_BATCH_SOURCE + ')')();

export function layoutProbeBatches(probes, stopAfter = new Set()) {
  const batches = []; let batch = [];
  for (const probe of probes) {
    batch.push(probe);
    // Pixel contrast sampling needs the page left at this exact time.
    if (batch.length >= 24 || stopAfter.has(probe.t)) { batches.push(batch); batch = []; }
  }
  if (batch.length) batches.push(batch);
  return batches;
}
