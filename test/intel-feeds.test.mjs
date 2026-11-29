import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseRssOrAtom,
  parseHfDailyPapers,
  refreshIntelInbox,
  getIntelInbox,
  selectIntelForQuery,
  loadIntelFeeds,
  INTEL_INBOX_FILE,
  INTEL_FEEDS_CONFIG_FILE,
} from '../lib/intel-feeds.mjs';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-intel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseRssOrAtom 解析 RSS 2.0 与 Atom，剥离 HTML、实体与跟踪参数', () => {
  const rss = `<?xml version="1.0"?><rss><channel>
    <item>
      <title><![CDATA[OpenAI &amp; New Agent Runtime]]></title>
      <link>https://example.com/post-1?utm_source=rss&amp;id=42#top</link>
      <pubDate>Fri, 27 Nov 2026 10:00:00 GMT</pubDate>
      <description><![CDATA[<p>Fast <b>reasoning</b> update.</p>]]></description>
    </item>
  </channel></rss>`;
  const items = parseRssOrAtom(rss, { id: 'rss-1', name: 'Test RSS', category: 'ai', weight: 1.2 });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'OpenAI & New Agent Runtime');
  assert.equal(items[0].url, 'https://example.com/post-1?id=42');
  assert.equal(items[0].publishedAt, '2026-11-27');
  assert.equal(items[0].snippet, 'Fast reasoning update.');
  assert.equal(items[0].source, 'Test RSS');

  const atom = `<?xml version="1.0"?><feed>
    <entry>
      <title>Atom Paper Release</title>
      <link rel="alternate" href="https://example.org/atom-1" />
      <updated>2026-11-28T05:00:00Z</updated>
      <summary>Concise summary here.</summary>
    </entry>
  </feed>`;
  const atomItems = parseRssOrAtom(atom, { id: 'atom-1', name: 'Atom Feed', category: 'science' });
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0].url, 'https://example.org/atom-1');
  assert.equal(atomItems[0].publishedAt, '2026-11-28');
});

test('parseHfDailyPapers 解析免费 Daily Papers JSON 并按点赞加权', () => {
  const payload = [
    {
      publishedAt: '2026-11-28T01:00:00.000Z',
      paper: {
        id: '2611.12345',
        title: 'Latent Reasoning Benchmark',
        summary: 'Compares latent vectors against CoT.',
        upvotes: 99,
      },
    },
  ];
  const items = parseHfDailyPapers(payload);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://huggingface.co/papers/2611.12345');
  assert.equal(items[0].upvotes, 99);
  assert.ok(items[0].score > 2.5);
});

test('refreshIntelInbox 容忍单源失败、过滤超窗旧闻、去重并落盘缓存', async t => {
  const root = tmp(t);
  const now = Date.parse('2026-11-28T12:00:00Z');
  const feeds = [
    { id: 'good-rss', name: 'Good RSS', type: 'rss', category: 'ai', weight: 1.2, url: 'https://good.test/rss' },
    { id: 'bad-rss', name: 'Bad RSS', type: 'rss', category: 'tech', weight: 1.0, url: 'https://bad.test/rss' },
    { id: 'hf', name: 'HF Papers', type: 'hf-papers', category: 'ai', weight: 1.3, url: 'https://hf.test/papers' },
  ];
  let fetches = 0;
  const fetchImpl = async url => {
    fetches++;
    if (url.includes('bad.test')) return { ok: false, status: 503 };
    if (url.includes('hf.test')) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ publishedAt: '2026-11-28T06:00:00Z', paper: { id: '2611.99999', title: 'Fresh Paper', summary: 'New method.', upvotes: 50 } }],
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => `<rss><channel>
        <item><title>Fresh Paper</title><link>https://dup.test/1</link><pubDate>Sat, 28 Nov 2026 07:00:00 GMT</pubDate></item>
        <item><title>Old News</title><link>https://good.test/old</link><pubDate>Mon, 01 Nov 2026 07:00:00 GMT</pubDate></item>
        <item><title>Recent Release</title><link>https://good.test/new</link><pubDate>Fri, 27 Nov 2026 12:00:00 GMT</pubDate></item>
      </channel></rss>`,
    };
  };

  const inbox = await refreshIntelInbox(root, { feeds, fetchImpl, now, windowHours: 72 });
  assert.equal(inbox.okFeeds, 2);
  assert.equal(inbox.errors.length, 1);
  assert.equal(inbox.errors[0].feedId, 'bad-rss');
  // Old News 超出 72h 窗口被过滤；Fresh Paper 同标题去重只留 1 条
  assert.equal(inbox.items.length, 2);
  assert.ok(fs.existsSync(path.join(root, INTEL_INBOX_FILE)));

  // 缓存未过期时 getIntelInbox 不重复联网
  const beforeFetches = fetches;
  const cached = await getIntelInbox(root, { query: 'AI 论文', now: now + 60000, fetchImpl, feeds });
  assert.equal(fetches, beforeFetches);
  assert.equal(cached.selected.length, 2);
});

test('loadIntelFeeds 支持 out/intel-feeds.json 自定义覆盖，selectIntelForQuery 按方向排序', t => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, INTEL_FEEDS_CONFIG_FILE), JSON.stringify({
    feeds: [
      { id: 'custom-1', name: 'Custom', type: 'rss', category: 'science', url: 'https://custom.test/feed' },
      { id: 'disabled-1', name: 'Off', type: 'rss', enabled: false, url: 'https://off.test/feed' },
    ],
  }));
  const feeds = loadIntelFeeds(root);
  assert.equal(feeds.length, 1);
  assert.equal(feeds[0].id, 'custom-1');

  const picked = selectIntelForQuery([
    { title: 'Protein folding breakthrough', category: 'science', rank: 1.5 },
    { title: 'Rust compiler speedups', category: 'tech', rank: 1.5 },
  ], '生命科学与蛋白结构', { limit: 1 });
  assert.equal(picked[0].title, 'Protein folding breakthrough');
});
