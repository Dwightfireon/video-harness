/* Zero-dependency seeded shrinking property-based testing engine (Node built-ins only).
 * Deterministic by seed; automatically shrinks failing inputs to minimal counterexamples. */

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shrinkInt(value, min, max) {
  const target = min <= 0 && max >= 0 ? 0 : min > 0 ? min : max;
  if (value === target) return [];
  const out = [target];
  let diff = value - target;
  while (Math.abs(diff) > 1) {
    diff = Math.trunc(diff / 2);
    const cand = value - diff;
    if (cand >= min && cand <= max && cand !== value) out.push(cand);
  }
  const step = value > target ? value - 1 : value + 1;
  if (step >= min && step <= max && !out.includes(step)) out.push(step);
  return out;
}

function shrinkArray(arr, elemShrink, minLen) {
  const out = [];
  if (arr.length > minLen) {
    if (minLen === 0) out.push([]);
    const half = Math.max(minLen, Math.floor(arr.length / 2));
    if (half < arr.length) {
      out.push(arr.slice(0, half));
      out.push(arr.slice(arr.length - half));
    }
    for (let i = 0; i < arr.length && out.length < 16; i++) {
      out.push([...arr.slice(0, i), ...arr.slice(i + 1)]);
    }
  }
  if (elemShrink) {
    for (let i = 0; i < arr.length && out.length < 32; i++) {
      for (const s of elemShrink(arr[i]).slice(0, 3)) {
        const copy = arr.slice();
        copy[i] = s;
        out.push(copy);
      }
    }
  }
  return out;
}

function shrinkString(str, minLen) {
  const chars = [...str];
  if (chars.length <= minLen) return [];
  const out = [];
  if (minLen === 0) out.push('');
  const half = Math.max(minLen, Math.floor(chars.length / 2));
  if (half < chars.length) {
    out.push(chars.slice(0, half).join(''));
    out.push(chars.slice(chars.length - half).join(''));
  }
  for (let i = 0; i < chars.length && out.length < 16; i++) {
    out.push([...chars.slice(0, i), ...chars.slice(i + 1)].join(''));
  }
  return out;
}

export const arb = {
  constant(value) {
    return { gen: () => value, shrink: () => [] };
  },

  bool() {
    return {
      gen: rng => rng() < 0.5,
      shrink: v => (v ? [false] : []),
    };
  },

  int(min = 0, max = 100) {
    return {
      gen: rng => min + Math.floor(rng() * (max - min + 1)),
      shrink: v => shrinkInt(v, min, max),
    };
  },

  float(min = 0, max = 1) {
    return {
      gen: rng => min + rng() * (max - min),
      shrink: v => {
        const out = [];
        const target = min <= 0 && max >= 0 ? 0 : min;
        if (v !== target) out.push(target);
        const rounded = Math.round(v * 100) / 100;
        if (rounded !== v && rounded >= min && rounded <= max) out.push(rounded);
        const mid = (v + target) / 2;
        if (mid !== v && Math.abs(v - target) > 1e-6) out.push(mid);
        return out;
      },
    };
  },

  oneOf(...values) {
    return {
      gen: rng => values[Math.floor(rng() * values.length)],
      shrink: v => (v !== values[0] ? [values[0]] : []),
    };
  },

  choose(...gens) {
    return {
      gen: rng => gens[Math.floor(rng() * gens.length)].gen(rng),
      shrink: () => [],
    };
  },

  string(alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789', minLen = 0, maxLen = 24) {
    const chars = [...alphabet];
    return {
      gen: rng => {
        const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
        let out = '';
        for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)];
        return out;
      },
      shrink: v => shrinkString(v, minLen),
    };
  },

  array(elem, minLen = 0, maxLen = 12) {
    return {
      gen: rng => {
        const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
        const out = [];
        for (let i = 0; i < len; i++) out.push(elem.gen(rng));
        return out;
      },
      shrink: v => shrinkArray(v, elem.shrink, minLen),
    };
  },

  uniqueArray(elem, minLen = 0, maxLen = 12, keyFn = x => String(x)) {
    return {
      gen: rng => {
        const target = minLen + Math.floor(rng() * (maxLen - minLen + 1));
        const seen = new Set(), out = [];
        for (let tries = 0; out.length < target && tries < target * 12 + 20; tries++) {
          const val = elem.gen(rng);
          const k = keyFn(val);
          if (!seen.has(k)) { seen.add(k); out.push(val); }
        }
        return out;
      },
      shrink: v => shrinkArray(v, null, minLen),
    };
  },

  record(shape) {
    const entries = Object.entries(shape);
    return {
      gen: rng => {
        const out = {};
        for (const [k, g] of entries) out[k] = g.gen(rng);
        return out;
      },
      shrink: obj => {
        const out = [];
        for (const [k, g] of entries) {
          if (!g.shrink) continue;
          for (const s of g.shrink(obj[k]).slice(0, 4)) {
            out.push({ ...obj, [k]: s });
          }
        }
        return out;
      },
    };
  },

  map(base, fn) {
    return {
      gen: rng => fn(base.gen(rng)),
      shrink: () => [],
    };
  },

  asciiWord(minLen = 2, maxLen = 12) {
    return this.string('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', minLen, maxLen);
  },

  cjk(minLen = 1, maxLen = 12) {
    return this.string('的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严', minLen, maxLen);
  },

  hexColor() {
    return this.map(this.string('0123456789abcdef', 6, 6), s => '#' + s);
  },

  isoDate(minYear = 2020, maxYear = 2026) {
    return this.map(
      this.record({ y: this.int(minYear, maxYear), m: this.int(1, 12), d: this.int(1, 28) }),
      ({ y, m, d }) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    );
  },

  httpUrl() {
    const hosts = ['example.com', 'arxiv.org', 'nature.com', 'github.com', 'docs.python.org', 'openai.com'];
    return this.map(
      this.record({
        proto: this.oneOf('https', 'http'),
        host: this.oneOf(...hosts),
        slug: this.string('abcdefghijklmnopqrstuvwxyz0123456789-_', 2, 14),
      }),
      ({ proto, host, slug }) => `${proto}://${host}/${slug}`,
    );
  },
};

function runCheck(prop, value) {
  try {
    const res = prop(value);
    if (res === false) return { ok: false, error: new Error('Property returned false') };
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

export function forAll(gen, prop, { runs = 100, seed = 0xC0FFEE42, maxShrinks = 150, label = '' } = {}) {
  const rng = mulberry32(seed);
  for (let i = 0; i < runs; i++) {
    const input = gen.gen(rng);
    const first = runCheck(prop, input);
    if (first.ok) continue;

    let best = input, bestErr = first.error, shrinks = 0;
    while (shrinks < maxShrinks && gen.shrink) {
      let improved = false;
      for (const cand of gen.shrink(best)) {
        const res = runCheck(prop, cand);
        if (!res.ok) {
          best = cand;
          bestErr = res.error;
          shrinks++;
          improved = true;
          break;
        }
      }
      if (!improved) break;
    }
    const detail = bestErr?.message || String(bestErr);
    throw new Error(
      `Property failed${label ? ` [${label}]` : ''} on run #${i + 1}/${runs} (seed=0x${seed.toString(16)}, shrinks=${shrinks}):\n` +
      `  Counterexample: ${JSON.stringify(best)}\n` +
      `  Error: ${detail}`,
    );
  }
}

export async function forAllAsync(gen, prop, { runs = 40, seed = 0xC0FFEE42, maxShrinks = 60, label = '' } = {}) {
  const rng = mulberry32(seed);
  for (let i = 0; i < runs; i++) {
    const input = gen.gen(rng);
    let err = null;
    try {
      const res = await prop(input);
      if (res === false) err = new Error('Property returned false');
    } catch (e) { err = e; }
    if (!err) continue;

    let best = input, bestErr = err, shrinks = 0;
    while (shrinks < maxShrinks && gen.shrink) {
      let improved = false;
      for (const cand of gen.shrink(best)) {
        let cerr = null;
        try {
          const res = await prop(cand);
          if (res === false) cerr = new Error('Property returned false');
        } catch (e) { cerr = e; }
        if (cerr) {
          best = cand;
          bestErr = cerr;
          shrinks++;
          improved = true;
          break;
        }
      }
      if (!improved) break;
    }
    const detail = bestErr?.message || String(bestErr);
    throw new Error(
      `Async property failed${label ? ` [${label}]` : ''} on run #${i + 1}/${runs} (seed=0x${seed.toString(16)}, shrinks=${shrinks}):\n` +
      `  Counterexample: ${JSON.stringify(best)}\n` +
      `  Error: ${detail}`,
    );
  }
}
