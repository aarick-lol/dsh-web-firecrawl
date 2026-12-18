/**
 * Deterministic unit & lifecycle test suite for `dsh-web-firecrawl`.
 * Zero network I/O: all HTTP calls, clocks, sleeps, and state paths are injected.
 *
 * Run: node --test test/provider.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  PROVIDER_ID,
  assertFetchableUrl,
  boundedOriginalQuestion,
  createFirecrawlWebProvider,
  maskKey,
  normalizeFirecrawlBaseURL,
  parseRetryAfterMs,
} from '../provider.mjs';
import { createQuotaStateStore } from '../state-store.mjs';

const TEST_KEYS = {
  FIRECRAWL_API_KEY: 'fc-test-secret-key-123456',
  DEEPSEEK_API_KEY: 'sk-test-deepseek-key-9999',
};

const silentLogger = { info() {}, warn() {}, error() {} };

function makeCredentials(available = Object.keys(TEST_KEYS), overrides = {}) {
  const map = { ...TEST_KEYS, ...overrides };
  return {
    resolve: async ref => (available.includes(ref) && map[ref] ? { value: map[ref], source: 'file' } : undefined),
    describe: async ref => ({ configured: available.includes(ref) && Boolean(map[ref]), source: 'file' }),
  };
}

function makeStubFetch(responder) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const call = {
      url,
      method: init.method ?? 'GET',
      redirect: init.redirect,
      headers: init.headers ?? {},
      body,
      signal: init.signal,
    };
    calls.push(call);
    const answer = await responder(call, calls.length);
    if (answer instanceof Error) throw answer;
    const headersMap = new Map(
      Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    return {
      status: answer.status ?? 200,
      headers: { get: name => headersMap.get(String(name).toLowerCase()) ?? null },
      text: async () => (typeof answer.text === 'string' ? answer.text : JSON.stringify(answer.json ?? {})),
    };
  };
  return { impl, calls };
}

const FIRECRAWL_SEARCH_OK = {
  status: 200,
  json: {
    success: true,
    data: {
      web: [
        { url: 'https://a.example', title: 'Alpha', description: 'first desc', highlights: ['hl 1', 'hl 2'] },
        { url: 'https://b.example', title: 'Beta', description: 'second desc' },
      ],
      news: [
        { url: 'https://news.example/1', title: 'News 1', snippet: 'breaking', date: '2026-12-17' },
      ],
    },
  },
};

const DEEPSEEK_SEARCH_OK = {
  status: 200,
  json: {
    results: [
      { url: 'https://ds.example', title: 'DS', snippet: 'ds snippet', summary: 'ds summary', date: '2026-12-10' },
    ],
  },
};

const DEEPSEEK_FETCH_OK = {
  status: 200,
  json: { content: '# DeepSeek Page\n\nfallback markdown' },
};

describe('dsh-web-firecrawl helpers', () => {
  it('normalizes Firecrawl base URLs with or without trailing /v2', () => {
    assert.equal(normalizeFirecrawlBaseURL('https://api.firecrawl.dev'), 'https://api.firecrawl.dev');
    assert.equal(normalizeFirecrawlBaseURL('https://api.firecrawl.dev/'), 'https://api.firecrawl.dev');
    assert.equal(normalizeFirecrawlBaseURL('https://api.firecrawl.dev/v2'), 'https://api.firecrawl.dev');
    assert.equal(normalizeFirecrawlBaseURL('https://api.firecrawl.dev/v2/'), 'https://api.firecrawl.dev');
    assert.equal(normalizeFirecrawlBaseURL('https://proxy.example/fc/v2/'), 'https://proxy.example/fc');
  });

  it('validates fetchable URLs locally before hitting the network', () => {
    assert.doesNotThrow(() => assertFetchableUrl('https://example.com/path?a=1'));
    assert.throws(() => assertFetchableUrl('file:///etc/passwd'), { code: 'WEB_INVALID_URL' });
    assert.throws(() => assertFetchableUrl('javascript:alert(1)'), { code: 'WEB_INVALID_URL' });
    assert.throws(() => assertFetchableUrl('https://user:pass@example.com/'), { code: 'WEB_INVALID_URL' });
    assert.throws(() => assertFetchableUrl('not-a-url'), { code: 'WEB_INVALID_URL' });
    assert.throws(() => assertFetchableUrl(`https://example.com/${'a'.repeat(3000)}`, 2048), { code: 'WEB_INVALID_URL' });
  });

  it('parses Retry-After seconds and HTTP dates, masks keys, bounds ori_question', () => {
    const t0 = Date.parse('2026-12-18T00:00:00Z');
    assert.equal(parseRetryAfterMs('45', t0), 45_000);
    assert.equal(parseRetryAfterMs('Fri, 18 Dec 2026 00:02:00 GMT', t0), 120_000);
    assert.equal(parseRetryAfterMs('invalid', t0), undefined);
    assert.equal(maskKey('fc-1234567890ab'), 'fc-…ab (15)');
    assert.equal(maskKey('short'), '••••');
    const longQ = '  hello\n\tworld  ' + '字'.repeat(200);
    assert.equal(Array.from(boundedOriginalQuestion(longQ)).length, 128);
  });
});

describe('dsh-web-firecrawl search & fetch happy paths and security invariants', () => {
  it('routes search to Firecrawl /v2/search with redirect:error and maps web + news results', async () => {
    const { impl, calls } = makeStubFetch(() => FIRECRAWL_SEARCH_OK);
    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      statePath: null,
      config: { searchSources: ['web', 'news'], presenceTtlMs: 0 },
    });

    assert.equal(provider.search.available(), true);
    assert.equal(await provider.search.ready(), true);
    const result = await provider.search.search({ query: 'firecrawl test', maxResults: 5 });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.firecrawl.dev/v2/search');
    assert.equal(calls[0].redirect, 'error');
    assert.equal(calls[0].headers.authorization, `Bearer ${TEST_KEYS.FIRECRAWL_API_KEY}`);
    assert.deepEqual(calls[0].body.sources, ['web', 'news']);
    assert.equal(calls[0].body.limit, 5);
    assert.equal(result.sources.length, 3);
    assert.equal(result.sources[0].summary, 'hl 1\nhl 2');
    assert.equal(result.sources[2].publishedAt, '2026-12-17');
    assert.equal(provider.status().counts.firecrawl, 1);
    assert.equal(provider.status().counts.fallbacks, 0);
    provider.dispose();
  });

  it('routes fetch to Firecrawl /v2/scrape with maxAge/blockAds/proxy and preserves non-2xx target statusCode', async () => {
    const { impl, calls } = makeStubFetch(() => ({
      status: 200,
      json: {
        success: true,
        data: {
          markdown: '# Not Found\n\nCustom 404 body',
          metadata: { statusCode: 404, url: 'https://final.example/missing' },
        },
      },
    }));
    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    const page = await provider.fetch.fetch({ url: 'https://start.example/missing' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.firecrawl.dev/v2/scrape');
    assert.equal(calls[0].redirect, 'error');
    assert.equal(calls[0].body.maxAge, 172_800_000);
    assert.equal(calls[0].body.blockAds, true);
    assert.equal(calls[0].body.proxy, 'auto');
    assert.equal(page.statusCode, 404);
    assert.equal(page.url, 'https://final.example/missing');
    assert.deepEqual(page.body, { kind: 'text', content: '# Not Found\n\nCustom 404 body' });
    assert.equal(provider.status().counts.firecrawl, 1);
    assert.equal(provider.status().counts.deepSeek, 0);
    provider.dispose();
  });

  it('rejects invalid / unsafe URLs locally without contacting Firecrawl or DeepSeek', async () => {
    const { impl, calls } = makeStubFetch(() => DEEPSEEK_FETCH_OK);
    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    await assert.rejects(() => provider.fetch.fetch({ url: 'file:///etc/shadow' }), { code: 'WEB_INVALID_URL' });
    await assert.rejects(() => provider.fetch.fetch({ url: 'https://admin:secret@example.com/' }), { code: 'WEB_INVALID_URL' });
    assert.equal(calls.length, 0);
    assert.equal(provider.status().counts.failures, 0);
    provider.dispose();
  });

  it('detects Firecrawl HTTP 200 with success:false and falls back to DeepSeek without opening cooldown', async () => {
    const { impl, calls } = makeStubFetch(call => {
      if (call.url.includes('firecrawl')) {
        return { status: 200, json: { success: false, code: 'SCRAPE_SITE_ERROR', error: 'Blocked by target' } };
      }
      return DEEPSEEK_FETCH_OK;
    });
    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    const page = await provider.fetch.fetch({ url: 'https://blocked.example' });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://api.deepseek.com/v1/tools/fetch');
    assert.equal(calls[1].redirect, 'error');
    assert.equal(page.body.content, '# DeepSeek Page\n\nfallback markdown');
    assert.equal(provider.status().counts.failures, 1);
    assert.equal(provider.status().counts.fallbacks, 1);
    assert.equal(provider.status().counts.deepSeek, 1);
    assert.equal(provider.status().quotaBlock.active, false);
    provider.dispose();
  });
});

describe('dsh-web-firecrawl billing-cycle quota exhaustion, persistence & reset recovery', () => {
  it('on 402: falls back to DeepSeek, queries free /v2/team/credit-usage, persists until billingPeriodEnd + 5m, survives restart, and resumes after reset', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-fc-state-'));
    const statePath = join(dir, 'state.json');

    try {
      let currentNow = Date.parse('2026-12-20T10:00:00.000Z');
      const billingPeriodEnd = '2027-01-09T01:16:42.911Z';
      const billingPeriodEndMs = Date.parse(billingPeriodEnd);
      let creditsRemaining = 0;

      const makeResponder = () => call => {
        if (call.url.endsWith('/v2/team/credit-usage')) {
          return {
            status: 200,
            json: {
              success: true,
              data: {
                remainingCredits: creditsRemaining,
                planCredits: 1000,
                billingPeriodStart: '2026-12-09T01:16:42.911Z',
                billingPeriodEnd,
              },
            },
          };
        }
        if (call.url.includes('firecrawl')) {
          if (creditsRemaining <= 0) {
            return { status: 402, json: { success: false, error: 'Payment Required: Insufficient credits' } };
          }
          return FIRECRAWL_SEARCH_OK;
        }
        return DEEPSEEK_SEARCH_OK;
      };

      // Instance 1: hits HTTP 402
      const { impl: fetch1, calls: calls1 } = makeStubFetch(makeResponder());
      const p1 = createFirecrawlWebProvider({
        credentials: makeCredentials(),
        logger: silentLogger,
        fetch: fetch1,
        now: () => currentNow,
        statePath,
        config: { presenceTtlMs: 0 },
      });

      const res1 = await p1.search.search({ query: 'out of credits' });
      await p1.flush();

      assert.equal(res1.sources[0].url, 'https://ds.example');
      assert.equal(calls1.filter(c => c.url.endsWith('/v2/team/credit-usage')).length, 1);
      const st1 = p1.status();
      assert.equal(st1.quotaBlock.active, true);
      assert.equal(st1.quotaBlock.blockedUntil, new Date(billingPeriodEndMs + 5 * 60_000).toISOString());
      assert.equal(st1.credits.billingPeriodEnd, billingPeriodEnd);
      assert.equal(st1.credits.remainingCredits, 0);
      assert.equal(st1.counts.fallbacks, 1);
      assert.equal(st1.counts.quotaEvents, 1);
      assert.equal(st1.counts.deepSeek, 1);

      // Verify state file exists with 0600 permissions
      const fileStat = await stat(statePath);
      assert.equal(fileStat.mode & 0o777, 0o600);
      const saved = JSON.parse(await readFile(statePath, 'utf8'));
      assert.equal(saved.billingPeriodEnd, billingPeriodEnd);
      assert.equal(saved.quotaBlockedUntil, new Date(billingPeriodEndMs + 5 * 60_000).toISOString());
      p1.dispose();

      // Instance 2 (simulates dsh-backend restart 5 days later, still BEFORE billingPeriodEnd):
      currentNow = Date.parse('2026-12-25T12:00:00.000Z');
      const { impl: fetch2, calls: calls2 } = makeStubFetch(makeResponder());
      const p2 = createFirecrawlWebProvider({
        credentials: makeCredentials(),
        logger: silentLogger,
        fetch: fetch2,
        now: () => currentNow,
        statePath,
        config: { presenceTtlMs: 0 },
      });

      assert.equal(p2.status().quotaBlock.active, true);
      const res2 = await p2.search.search({ query: 'during billing block' });
      assert.equal(res2.sources[0].url, 'https://ds.example');
      // ZERO calls to Firecrawl before reset!
      assert.equal(calls2.filter(c => c.url.includes('firecrawl')).length, 0);
      assert.equal(calls2.length, 1);
      assert.equal(calls2[0].url, 'https://api.deepseek.com/v1/tools/search');
      assert.equal(p2.status().counts.skippedQuota, 1);
      assert.equal(p2.status().counts.deepSeek, 1);

      // Advance clock past billingPeriodEnd + 5 min, but rollover is slightly delayed (still 0 credits):
      currentNow = billingPeriodEndMs + 6 * 60_000;
      const res3 = await p2.search.search({ query: 'delayed rollover' });
      await p2.flush();
      assert.equal(res3.sources[0].url, 'https://ds.example');
      // Should probe /v2/team/credit-usage ONLY (never hit /v2/search with 0 credits!)
      assert.equal(calls2.filter(c => c.url.endsWith('/v2/team/credit-usage')).length, 1);
      assert.equal(calls2.filter(c => c.url.endsWith('/v2/search')).length, 0);
      assert.equal(p2.status().quotaBlock.active, true);
      assert.equal(p2.status().quotaBlock.blockedUntil, new Date(currentNow + 15 * 60_000).toISOString());

      // Advance 16 more minutes; credits have now reset to 1000!
      currentNow += 16 * 60_000;
      creditsRemaining = 1000;
      const res4 = await p2.search.search({ query: 'after reset' });
      await p2.flush();
      assert.equal(res4.sources[0].url, 'https://a.example');
      assert.equal(p2.status().quotaBlock.active, false);
      assert.equal(p2.status().credits.remainingCredits, 1000);
      assert.equal(p2.status().counts.firecrawl, 1);
      assert.equal(p2.status().activeBackend, 'firecrawl');
      p2.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent 402 credit-usage lookups across parallel multi-query searches', async () => {
    let currentNow = Date.parse('2026-12-20T10:00:00.000Z');
    const { impl, calls } = makeStubFetch(call => {
      if (call.url.endsWith('/v2/team/credit-usage')) {
        return {
          status: 200,
          json: {
            success: true,
            data: { remainingCredits: 0, planCredits: 1000, billingPeriodEnd: '2027-01-09T01:16:42.911Z' },
          },
        };
      }
      if (call.url.includes('firecrawl')) {
        return { status: 402, json: { success: false, error: 'Insufficient credits' } };
      }
      return DEEPSEEK_SEARCH_OK;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      now: () => currentNow,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    await Promise.all([
      provider.search.search({ query: 'q1' }),
      provider.search.search({ query: 'q2' }),
      provider.search.search({ query: 'q3' }),
      provider.search.search({ query: 'q4' }),
    ]);
    await provider.flush();

    assert.equal(calls.filter(c => c.url.endsWith('/v2/team/credit-usage')).length, 1);
    assert.equal(provider.status().counts.deepSeek, 4);
    provider.dispose();
  });

  it('clears quota/auth cooldown immediately when FIRECRAWL_API_KEY is updated or recheckCredits finds balance', async () => {
    let currentNow = Date.parse('2026-12-20T10:00:00.000Z');
    let keyValid = false;
    const { impl } = makeStubFetch(call => {
      if (call.url.endsWith('/v2/team/credit-usage')) {
        return keyValid
          ? { status: 200, json: { success: true, data: { remainingCredits: 500, planCredits: 1000, billingPeriodEnd: '2027-01-09T01:16:42.911Z' } } }
          : { status: 401, json: { success: false, error: 'Unauthorized' } };
      }
      if (call.url.includes('firecrawl')) {
        return keyValid ? FIRECRAWL_SEARCH_OK : { status: 401, json: { success: false, error: 'Invalid API key' } };
      }
      return DEEPSEEK_SEARCH_OK;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      now: () => currentNow,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    // Hit 401 -> auth block active
    await provider.search.search({ query: 'bad key' });
    assert.equal(provider.status().quotaBlock.active, true);
    assert.equal(provider.status().quotaBlock.kind, 'auth');

    // Rotate key via credentials/reference-updated -> immediately cleared
    keyValid = true;
    await provider.onCredentialUpdated('FIRECRAWL_API_KEY');
    assert.equal(provider.status().quotaBlock.active, false);

    const ok = await provider.search.search({ query: 'good key' });
    assert.equal(ok.sources[0].url, 'https://a.example');
    provider.dispose();
  });

  it('falls back to exponential backoff when credit-usage fails after 402', async () => {
    let currentNow = Date.parse('2026-12-20T10:00:00.000Z');
    const { impl } = makeStubFetch(call => {
      if (call.url.endsWith('/v2/team/credit-usage')) return { status: 503, json: { error: 'unavailable' } };
      if (call.url.includes('firecrawl')) return { status: 402, json: { success: false, error: 'Insufficient credits' } };
      return DEEPSEEK_SEARCH_OK;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      now: () => currentNow,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    await provider.search.search({ query: 'q' });
    await provider.flush();
    assert.equal(provider.status().quotaBlock.active, true);
    // First backoff step = 1 hour
    assert.equal(provider.status().quotaBlock.blockedUntil, new Date(currentNow + 60 * 60_000).toISOString());
    provider.dispose();
  });
});

describe('dsh-web-firecrawl rate limits, DeepSeek QPS pacing, ori_question, and aborts', () => {
  it('honors Retry-After header on 429 without wiping persisted state', async () => {
    let currentNow = Date.parse('2026-12-20T10:00:00.000Z');
    const { impl, calls } = makeStubFetch(call => {
      if (call.url.includes('firecrawl')) {
        return {
          status: 429,
          headers: { 'retry-after': '120' },
          json: { success: false, error: 'Rate limit exceeded' },
        };
      }
      return DEEPSEEK_SEARCH_OK;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      now: () => currentNow,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    await provider.search.search({ query: 'rl 1' });
    assert.equal(provider.status().rateLimitCooldown.active, true);
    assert.equal(provider.status().rateLimitCooldown.remainingSeconds, 120);
    assert.equal(provider.status().quotaBlock.active, false);

    // Next call skips Firecrawl during 120s window
    await provider.search.search({ query: 'rl 2' });
    assert.equal(calls.filter(c => c.url.includes('firecrawl')).length, 1);
    assert.equal(provider.status().counts.skippedRateLimit, 1);
    provider.dispose();
  });

  it('paces DeepSeek fallback searches to 5 QPS and forwards ori_question + structured error messages', async () => {
    let currentNow = Date.parse('2026-12-20T10:00:00.000Z');
    const sleeps = [];
    const { impl, calls } = makeStubFetch(call => {
      if (call.body?.query === 'trigger-err') {
        return { status: 500, json: { error: { message: 'nested upstream error' } } };
      }
      return DEEPSEEK_SEARCH_OK;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(['DEEPSEEK_API_KEY']),
      logger: silentLogger,
      fetch: impl,
      now: () => currentNow,
      sleep: async ms => {
        sleeps.push(ms);
        currentNow += ms;
      },
      getOriginalQuestion: () => '  What is the latest   Firecrawl billing policy?  ',
      statePath: null,
      config: { presenceTtlMs: 0, deepSeekSearchRps: 2 },
    });

    await provider.search.search({ query: 'q1' });
    await provider.search.search({ query: 'q2' });
    await provider.search.search({ query: 'q3' });

    assert.equal(sleeps.length, 1);
    assert.equal(sleeps[0], 1001);
    assert.equal(calls[0].body.ori_question, 'What is the latest Firecrawl billing policy?');
    assert.equal(calls[0].redirect, 'error');

    await assert.rejects(
      () => provider.search.search({ query: 'trigger-err' }),
      /nested upstream error/,
    );
    provider.dispose();
  });

  it('rethrows caller AbortSignal immediately without falling back to DeepSeek', async () => {
    const controller = new AbortController();
    const { impl, calls } = makeStubFetch(() => {
      controller.abort(new Error('user stopped'));
      const err = new DOMException('Aborted', 'AbortError');
      throw err;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    await assert.rejects(
      () => provider.search.search({ query: 'cancel me' }, controller.signal),
      { code: 'WEB_ABORTED' },
    );
    assert.equal(calls.length, 1);
    assert.equal(provider.status().counts.deepSeek, 0);
    provider.dispose();
  });

  it('recovers cleanly from corrupt state.json on startup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-fc-corrupt-'));
    const statePath = join(dir, 'state.json');
    try {
      await writeFile(statePath, '{not valid json!!!', 'utf8');
      const store = createQuotaStateStore({ filePath: statePath, logger: silentLogger });
      const loaded = store.loadSync();
      assert.equal(loaded.quotaBlockedUntil, 0);
      assert.equal(loaded.billingPeriodEnd, '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses PROVIDER_ID === firecrawl and handles missing credentials clearly', async () => {
    assert.equal(PROVIDER_ID, 'firecrawl');
    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials([]),
      logger: silentLogger,
      fetch: makeStubFetch(() => DEEPSEEK_SEARCH_OK).impl,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    assert.equal(await provider.search.ready(), false);
    await assert.rejects(() => provider.search.search({ query: 'none' }), { code: 'WEB_PROVIDER_CREDENTIAL_MISSING' });
    provider.dispose();
  });

  it('falls back to DeepSeek when Firecrawl times out internally (distinct from caller abort)', async () => {
    const { impl, calls } = makeStubFetch((call) => {
      if (call.url.includes('firecrawl')) {
        return new Promise((_resolve, reject) => {
          // A real socket keeps Node alive while the provider's timeout is unref'ed.
          const requestDeadline = setTimeout(() => reject(new Error('The stub request was never aborted')), 1_000);
          call.signal.addEventListener('abort', () => {
            clearTimeout(requestDeadline);
            reject(new DOMException('Timeout', 'AbortError'));
          }, { once: true });
        });
      }
      return DEEPSEEK_FETCH_OK;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      statePath: null,
      config: { presenceTtlMs: 0, fetchTimeoutMs: 25, fetchApiTimeoutMs: 20 },
    });

    const page = await provider.fetch.fetch({ url: 'https://slow.example' });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(page.body.content, '# DeepSeek Page\n\nfallback markdown');
    assert.equal(provider.status().counts.failures, 1);
    assert.equal(provider.status().counts.fallbacks, 1);
    assert.equal(provider.status().counts.deepSeek, 1);
    provider.dispose();
  });

  it('treats remainingCredits === 1 after a search 402 as exhausted until billingPeriodEnd and clears on manual recheckCredits top-up', async () => {
    let currentNow = Date.parse('2026-12-20T10:00:00.000Z');
    let remaining = 1;
    const billingPeriodEnd = '2027-01-09T01:16:42.911Z';
    const { impl } = makeStubFetch(call => {
      if (call.url.endsWith('/v2/team/credit-usage')) {
        return {
          status: 200,
          json: { success: true, data: { remainingCredits: remaining, planCredits: 1000, billingPeriodEnd } },
        };
      }
      if (call.url.includes('firecrawl')) {
        return remaining >= 2
          ? FIRECRAWL_SEARCH_OK
          : { status: 402, json: { success: false, error: 'Insufficient credits for search' } };
      }
      return DEEPSEEK_SEARCH_OK;
    });

    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      now: () => currentNow,
      statePath: null,
      config: { presenceTtlMs: 0 },
    });

    await provider.search.search({ query: 'need 2 credits' });
    await provider.flush();
    assert.equal(provider.status().quotaBlock.active, true);
    assert.equal(provider.status().quotaBlock.blockedUntil, new Date(Date.parse(billingPeriodEnd) + 5 * 60_000).toISOString());

    // User manually tops up before billingPeriodEnd and runs firecrawl_status({ recheckCredits: true })
    remaining = 500;
    await provider.recheckCredits();
    assert.equal(provider.status().quotaBlock.active, false);
    assert.equal(provider.status().credits.remainingCredits, 500);
    const res = await provider.search.search({ query: 'topped up' });
    assert.equal(res.sources[0].url, 'https://a.example');
    provider.dispose();
  });

  it('respects fallback=none by raising Firecrawl error instead of calling DeepSeek', async () => {
    const { impl, calls } = makeStubFetch(() => ({ status: 500, json: { success: false, error: 'boom' } }));
    const provider = createFirecrawlWebProvider({
      credentials: makeCredentials(),
      logger: silentLogger,
      fetch: impl,
      statePath: null,
      config: { presenceTtlMs: 0, fallback: 'none' },
    });

    await assert.rejects(() => provider.search.search({ query: 'strict' }), /Firecrawl search failed/);
    assert.equal(calls.length, 1);
    provider.dispose();
  });
});
