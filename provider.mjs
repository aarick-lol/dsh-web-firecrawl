/**
 * Firecrawl search + scrape clients with persistent billing-cycle quota tracking
 * and an automatic DeepSeek Search / Fetch API fallback.
 *
 * Why fallback lives inside one provider: `ctx.web` selects one registered provider
 * per call and never retries a second provider on failure.
 *
 * Failure routing:
 *   invalid URL             -> WEB_INVALID_URL locally (no API call, no fallback)
 *   caller abort            -> WEB_ABORTED rethrown (no fallback, no cooldown)
 *   402 / 403 paid_plan     -> immediate DeepSeek fallback + free GET /v2/team/credit-usage
 *                              to block Firecrawl until `billingPeriodEnd + buffer` (persisted)
 *   401 invalid key         -> DeepSeek fallback + persisted 6h auth cooldown (cleared on key update)
 *   429 rate / concurrency  -> DeepSeek fallback + short in-memory cooldown (honors Retry-After)
 *   other 4xx/5xx/timeout/  -> DeepSeek fallback for this call only (no cooldown)
 *   200 + success:false
 *
 * Zero external dependencies: Node built-ins and global fetch only.
 * @module dsh-web-firecrawl/provider
 */
import { createQuotaStateStore } from './state-store.mjs';

/** Registry id for both search and fetch capabilities on `ctx.web`. */
export const PROVIDER_ID = 'firecrawl';

/** Display title shown in DSH's Web search and fetch provider picker. */
export const PROVIDER_TITLE = 'Firecrawl';

export const PROVIDER_DESCRIPTION = {
  en: 'Firecrawl /v2 search and scrape first; when credits are exhausted, automatically uses the DeepSeek Search and Fetch APIs until the Firecrawl billing period resets.',
  zh: '优先使用 Firecrawl /v2 搜索与抓取；额度耗尽后自动切回 DeepSeek 官方搜索/抓取 API，待 Firecrawl 账期重置并确认余额恢复后再自动切回。',
  de: 'Zuerst Firecrawl /v2 (Suche und Abruf); bei erschöpften Credits automatisch DeepSeek Search/Fetch bis zum Zurücksetzen des Firecrawl-Abrechnungszeitraums.',
};

export const USER_AGENT = 'dsh-web-firecrawl/1.1.0 (+https://github.com/aarick-lol/dsh-web-firecrawl)';
const DEEPSEEK_USER_AGENT = 'deepseek-harness/0.0.1';

/** Longest `ori_question` accepted by DeepSeek Search API, in Unicode code points. */
const ORIGINAL_QUESTION_MAX_CHARS = 128;

const DEFAULTS = {
  baseURL: 'https://api.firecrawl.dev',
  apiKeyEnv: 'FIRECRAWL_API_KEY',
  deepSeekApiKeyEnv: 'DEEPSEEK_API_KEY',
  deepSeekBaseURL: 'https://api.deepseek.com/v1/tools',
  /** Firecrawl search result sources (`web` and/or `news`). */
  searchSources: ['web'],
  /** Default result count when caller omits `maxResults`. */
  searchLimit: 10,
  /** Hard cap Firecrawl accepts for `limit`. */
  searchLimitMax: 50,
  /** Scrape search hits inline for full Markdown snippets (off by default to save credits). */
  scrapeContent: false,
  /** Optional per-snippet character cap when `scrapeContent` is enabled. */
  maxCharsPerResult: undefined,
  /** Firecrawl scrape format (`markdown` or `html`). */
  fetchFormat: 'markdown',
  onlyMainContent: true,
  /** Firecrawl cached-page age in ms (2 days, matching Firecrawl API default). */
  maxAgeMs: 172_800_000,
  waitForMs: 0,
  mobile: false,
  blockAds: true,
  proxy: 'auto',
  maxUrlLength: 2048,
  /**
   * Per-call timeouts sized to leave room for DeepSeek fallback inside
   * `dsh-tool-web`'s default 60s (`web_search`) and 30s (`web_fetch`) budgets.
   */
  searchTimeoutMs: 25_000,
  searchApiTimeoutMs: 22_000,
  fetchTimeoutMs: 18_000,
  fetchApiTimeoutMs: 15_000,
  deepSeekTimeoutMs: 20_000,
  creditCheckTimeoutMs: 8_000,
  /** Decoded fetch body cap (matches `dsh-tool-web`'s 200k default). */
  scrapeMaxChars: 200_000,
  /** DeepSeek Search API account-wide 5 QPS limit. */
  deepSeekSearchRps: 5,
  /** Extra buffer after `billingPeriodEnd` before probing for reset credits. */
  quotaResetBufferMs: 5 * 60_000,
  /** Short guard set synchronously on 402 while `/v2/team/credit-usage` is in flight. */
  provisionalQuotaGuardMs: 5 * 60_000,
  /** Delay before re-probing `/v2/team/credit-usage` if rollover is slightly late. */
  recheckAfterResetDelayMs: 15 * 60_000,
  /** Short guard if 402 occurred while `credit-usage` still reported enough credits. */
  transientQuotaCooldownMs: 15 * 60_000,
  /** Backoff progression when `credit-usage` fails or has no future `billingPeriodEnd`. */
  fallbackBackoffScheduleMs: [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000],
  /** Persisted cooldown for HTTP 401 invalid API key (cleared immediately on key update). */
  authCooldownMs: 6 * 60 * 60_000,
  /** Default in-memory cooldown for HTTP 429 when `Retry-After` is absent. */
  rateLimitCooldownMs: 60_000,
  rateLimitMinMs: 5_000,
  rateLimitMaxMs: 10 * 60_000,
  /** Credential presence cache TTL; `ready()` and `credentials/reference-updated` refresh it. */
  presenceTtlMs: 30_000,
};

/** Normalize Firecrawl base URL to its origin+prefix WITHOUT trailing `/v2` or `/`. */
export function normalizeFirecrawlBaseURL(raw) {
  const trimmed = String(raw ?? DEFAULTS.baseURL).trim().replace(/\/+$/u, '');
  return trimmed.replace(/\/v2$/iu, '');
}

/** Normalize any URL base by trimming trailing slashes. */
function stripTrailingSlashes(raw) {
  return String(raw ?? '').trim().replace(/\/+$/u, '');
}

/** Validate a fetch target URL locally before sending credentials over the network. */
export function assertFetchableUrl(url, maxUrlLength = DEFAULTS.maxUrlLength, makeError = defaultMakeError) {
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw makeError('URL must be a non-empty string', 'WEB_INVALID_URL');
  }
  if (url.length > maxUrlLength) {
    throw makeError(`URL exceeds the ${maxUrlLength}-character limit`, 'WEB_INVALID_URL');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw makeError(`Invalid URL: ${url}`, 'WEB_INVALID_URL', error);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeError(
      `Unsupported URL scheme "${parsed.protocol}"; only http and https are fetchable`,
      'WEB_INVALID_URL',
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw makeError('URL must not carry embedded credentials', 'WEB_INVALID_URL');
  }
}

/** Parse a `Retry-After` HTTP header (delta-seconds or HTTP-date) into ms, or `undefined`. */
export function parseRetryAfterMs(headerValue, nowMs) {
  if (typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, timestamp - nowMs);
}

/** Never log a raw credential: return `fc-…yz (35)`. */
export function maskKey(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const chars = Array.from(value);
  if (chars.length <= 8) return '••••';
  return `${chars.slice(0, 3).join('')}…${chars.slice(-2).join('')} (${chars.length})`;
}

/** Bound the triggering user question to DeepSeek Search API's 128-code-point limit. */
export function boundedOriginalQuestion(question) {
  if (typeof question !== 'string') return undefined;
  const collapsed = question.replace(/\s+/gu, ' ').trim();
  if (collapsed.length === 0) return undefined;
  return Array.from(collapsed).slice(0, ORIGINAL_QUESTION_MAX_CHARS).join('');
}

function defaultMakeError(message, code, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function isAbort(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function isValidUrl(value) {
  return typeof value === 'string' && value.length > 0 && URL.canParse(value);
}

function isNonblank(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function firstNonblank(...values) {
  return values.find(isNonblank);
}

function clip(value, maxChars) {
  if (value === undefined || !isPositiveInteger(maxChars) || value.length <= maxChars) return value;
  return value.slice(0, maxChars);
}

function readHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return typeof v === 'string' ? v : undefined;
  }
  return undefined;
}

function extractDeepSeekErrorMessage(json, text) {
  if (json && typeof json === 'object') {
    if (typeof json.error === 'string' && json.error.length > 0) return json.error;
    if (json.error && typeof json.error === 'object' && typeof json.error.message === 'string' && json.error.message.length > 0) {
      return json.error.message;
    }
    if (typeof json.message === 'string' && json.message.length > 0) return json.message;
  }
  return typeof text === 'string' ? text.slice(0, 200) : '';
}

function defaultEnvLookup(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function resolveDeepSeekBaseURL(envLookup) {
  const explicit = envLookup('DSH_DEEPSEEK_WEB_BASE_URL');
  if (explicit) return stripTrailingSlashes(explicit);
  const modelBase = envLookup('DEEPSEEK_BASE_URL');
  if (modelBase) {
    try {
      return `${new URL(modelBase).origin}/v1/tools`;
    } catch {
      /* malformed override: fall through to public default */
    }
  }
  return DEFAULTS.deepSeekBaseURL;
}

function normalizeSearchSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return [...DEFAULTS.searchSources];
  const valid = sources.filter(s => s === 'web' || s === 'news');
  return valid.length > 0 ? [...new Set(valid)] : [...DEFAULTS.searchSources];
}

function defaultSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Create the Firecrawl search & fetch providers plus their shared routing,
 * credit-usage reset tracking, and DeepSeek fallback runtime.
 */
export function createFirecrawlWebProvider(options = {}) {
  const envLookup = options.envLookup ?? defaultEnvLookup;
  const userConfig = options.config ?? {};
  const fallbackRaw = userConfig.fallback ?? envLookup('DSH_FIRECRAWL_FALLBACK') ?? 'deepseek';

  const config = {
    baseURL: normalizeFirecrawlBaseURL(userConfig.baseURL ?? envLookup('FIRECRAWL_BASE_URL') ?? DEFAULTS.baseURL),
    apiKeyEnv: userConfig.apiKeyEnv ?? envLookup('FIRECRAWL_API_KEY_REF') ?? DEFAULTS.apiKeyEnv,
    deepSeekApiKeyEnv: userConfig.deepSeekApiKeyEnv ?? envLookup('DSH_DEEPSEEK_WEB_API_KEY_REF') ?? DEFAULTS.deepSeekApiKeyEnv,
    deepSeekBaseURL: stripTrailingSlashes(userConfig.deepSeekBaseURL ?? resolveDeepSeekBaseURL(envLookup)),
    fallback: fallbackRaw === 'none' ? 'none' : 'deepseek',
    searchSources: normalizeSearchSources(userConfig.searchSources ?? userConfig.sources),
    searchLimit: userConfig.searchLimit ?? DEFAULTS.searchLimit,
    scrapeContent: Boolean(userConfig.scrapeContent ?? DEFAULTS.scrapeContent),
    maxCharsPerResult: userConfig.maxCharsPerResult ?? DEFAULTS.maxCharsPerResult,
    includeDomains: Array.isArray(userConfig.includeDomains) && userConfig.includeDomains.length > 0 ? [...userConfig.includeDomains] : undefined,
    excludeDomains: Array.isArray(userConfig.excludeDomains) && userConfig.excludeDomains.length > 0 ? [...userConfig.excludeDomains] : undefined,
    tbs: isNonblank(userConfig.tbs) ? userConfig.tbs.trim() : undefined,
    country: isNonblank(userConfig.country) ? userConfig.country.trim() : undefined,
    location: isNonblank(userConfig.location) ? userConfig.location.trim() : undefined,
    fetchFormat: userConfig.fetchFormat === 'html' ? 'html' : DEFAULTS.fetchFormat,
    onlyMainContent: userConfig.onlyMainContent !== false,
    maxAgeMs: Number.isInteger(userConfig.maxAgeMs) && userConfig.maxAgeMs >= 0 ? userConfig.maxAgeMs : DEFAULTS.maxAgeMs,
    waitForMs: Number.isInteger(userConfig.waitForMs) && userConfig.waitForMs >= 0 ? userConfig.waitForMs : DEFAULTS.waitForMs,
    mobile: Boolean(userConfig.mobile ?? DEFAULTS.mobile),
    blockAds: userConfig.blockAds !== false,
    proxy: ['auto', 'basic', 'stealth'].includes(userConfig.proxy) ? userConfig.proxy : DEFAULTS.proxy,
    maxUrlLength: isPositiveInteger(userConfig.maxUrlLength) ? userConfig.maxUrlLength : DEFAULTS.maxUrlLength,
    searchTimeoutMs: isPositiveInteger(userConfig.searchTimeoutMs) ? userConfig.searchTimeoutMs : DEFAULTS.searchTimeoutMs,
    searchApiTimeoutMs: isPositiveInteger(userConfig.searchApiTimeoutMs) ? userConfig.searchApiTimeoutMs : DEFAULTS.searchApiTimeoutMs,
    fetchTimeoutMs: isPositiveInteger(userConfig.fetchTimeoutMs) ? userConfig.fetchTimeoutMs : DEFAULTS.fetchTimeoutMs,
    fetchApiTimeoutMs: isPositiveInteger(userConfig.fetchApiTimeoutMs) ? userConfig.fetchApiTimeoutMs : DEFAULTS.fetchApiTimeoutMs,
    deepSeekTimeoutMs: isPositiveInteger(userConfig.deepSeekTimeoutMs) ? userConfig.deepSeekTimeoutMs : DEFAULTS.deepSeekTimeoutMs,
    creditCheckTimeoutMs: isPositiveInteger(userConfig.creditCheckTimeoutMs) ? userConfig.creditCheckTimeoutMs : DEFAULTS.creditCheckTimeoutMs,
    scrapeMaxChars: isPositiveInteger(userConfig.scrapeMaxChars) ? userConfig.scrapeMaxChars : DEFAULTS.scrapeMaxChars,
    deepSeekSearchRps: isPositiveInteger(userConfig.deepSeekSearchRps) ? userConfig.deepSeekSearchRps : DEFAULTS.deepSeekSearchRps,
    quotaResetBufferMs:
      typeof userConfig.quotaResetBufferMs === 'number' && userConfig.quotaResetBufferMs >= 0
        ? userConfig.quotaResetBufferMs
        : DEFAULTS.quotaResetBufferMs,
    provisionalQuotaGuardMs:
      typeof userConfig.provisionalQuotaGuardMs === 'number' && userConfig.provisionalQuotaGuardMs >= 0
        ? userConfig.provisionalQuotaGuardMs
        : DEFAULTS.provisionalQuotaGuardMs,
    recheckAfterResetDelayMs:
      typeof userConfig.recheckAfterResetDelayMs === 'number' && userConfig.recheckAfterResetDelayMs >= 0
        ? userConfig.recheckAfterResetDelayMs
        : DEFAULTS.recheckAfterResetDelayMs,
    transientQuotaCooldownMs:
      typeof userConfig.transientQuotaCooldownMs === 'number' && userConfig.transientQuotaCooldownMs >= 0
        ? userConfig.transientQuotaCooldownMs
        : DEFAULTS.transientQuotaCooldownMs,
    fallbackBackoffScheduleMs:
      Array.isArray(userConfig.fallbackBackoffScheduleMs) && userConfig.fallbackBackoffScheduleMs.length > 0
        ? userConfig.fallbackBackoffScheduleMs
        : DEFAULTS.fallbackBackoffScheduleMs,
    authCooldownMs:
      typeof userConfig.authCooldownMs === 'number' && userConfig.authCooldownMs >= 0
        ? userConfig.authCooldownMs
        : DEFAULTS.authCooldownMs,
    rateLimitCooldownMs:
      typeof userConfig.rateLimitCooldownMs === 'number' && userConfig.rateLimitCooldownMs >= 0
        ? userConfig.rateLimitCooldownMs
        : DEFAULTS.rateLimitCooldownMs,
    rateLimitMinMs:
      typeof userConfig.rateLimitMinMs === 'number' && userConfig.rateLimitMinMs >= 0
        ? userConfig.rateLimitMinMs
        : DEFAULTS.rateLimitMinMs,
    rateLimitMaxMs:
      typeof userConfig.rateLimitMaxMs === 'number' && userConfig.rateLimitMaxMs >= 0
        ? userConfig.rateLimitMaxMs
        : DEFAULTS.rateLimitMaxMs,
    presenceTtlMs:
      typeof userConfig.presenceTtlMs === 'number' && userConfig.presenceTtlMs >= 0
        ? userConfig.presenceTtlMs
        : DEFAULTS.presenceTtlMs,
  };

  const credentials = options.credentials;
  const logger = options.logger ?? console;
  const makeError = options.makeError ?? defaultMakeError;
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const sleepImpl = options.sleep ?? defaultSleep;
  const getOriginalQuestion = options.getOriginalQuestion;

  const stateStore =
    options.stateStore
    ?? createQuotaStateStore({
      filePath: options.statePath !== undefined ? options.statePath : userConfig.statePath,
      logger,
    });

  const persisted = stateStore.loadSync();

  const state = {
    firecrawlConfigured: false,
    deepSeekConfigured: false,
    presenceCheckedAt: 0,
    /** Persisted quota or auth block timestamp (ms epoch). 0 = not blocked. */
    quotaBlockedUntil: persisted.quotaBlockedUntil,
    quotaKind: persisted.quotaKind,
    quotaReason: persisted.quotaReason,
    minResumeCredits: persisted.minResumeCredits,
    backoffAttempts: persisted.backoffAttempts,
    /** Short in-memory rate-limit (429) cooldown timestamp (ms epoch). */
    rateLimitUntil: 0,
    rateLimitReason: '',
    /** Last observed Firecrawl billing snapshot from `/v2/team/credit-usage`. */
    credits: {
      remainingCredits: persisted.remainingCredits,
      planCredits: persisted.planCredits,
      billingPeriodStart: persisted.billingPeriodStart,
      billingPeriodEnd: persisted.billingPeriodEnd,
      checkedAt: persisted.checkedAt,
    },
    counts: {
      firecrawl: 0,
      deepSeek: 0,
      fallbacks: 0,
      skippedQuota: 0,
      skippedRateLimit: 0,
      quotaEvents: 0,
      failures: 0,
    },
    events: [],
  };

  /** Monotonic window of DeepSeek Search request start timestamps (ms) for 5 QPS pacing. */
  const deepSeekSearchStarts = [];
  /** Single-flight deduplication for free `/v2/team/credit-usage` calls. */
  let inFlightCreditSync = null;
  let disposed = false;

  if (state.quotaBlockedUntil > 0) {
    logger.info?.(
      '[firecrawl] restored persisted %s block until %s (billingPeriodEnd=%s)',
      state.quotaKind || 'quota',
      new Date(state.quotaBlockedUntil).toISOString(),
      state.credits.billingPeriodEnd || 'unknown',
    );
  }

  function record(kind, detail) {
    state.events.push({ at: new Date(now()).toISOString(), kind, detail });
    if (state.events.length > 16) state.events.shift();
  }

  function persistState() {
    return stateStore.save({
      quotaBlockedUntil: state.quotaBlockedUntil,
      quotaKind: state.quotaKind,
      quotaReason: state.quotaReason,
      minResumeCredits: state.minResumeCredits,
      backoffAttempts: state.backoffAttempts,
      billingPeriodStart: state.credits.billingPeriodStart,
      billingPeriodEnd: state.credits.billingPeriodEnd,
      remainingCredits: state.credits.remainingCredits,
      planCredits: state.credits.planCredits,
      checkedAt: state.credits.checkedAt,
      updatedAt: new Date(now()).toISOString(),
    });
  }

  function nextBackoffMs() {
    const idx = Math.min(state.backoffAttempts, config.fallbackBackoffScheduleMs.length - 1);
    state.backoffAttempts += 1;
    return config.fallbackBackoffScheduleMs[idx];
  }

  function clearQuotaBlock(reasonEvent, detail) {
    const wasBlocked = state.quotaBlockedUntil > 0;
    state.quotaBlockedUntil = 0;
    state.quotaKind = '';
    state.quotaReason = '';
    state.minResumeCredits = 1;
    state.backoffAttempts = 0;
    if (wasBlocked && reasonEvent) {
      record(reasonEvent, detail);
      logger.info?.('[firecrawl] %s', detail);
    }
    void persistState();
  }

  /** Read a credential value through DSH's credential store first, then launch env. */
  async function readCredential(ref) {
    if (credentials?.resolve) {
      const resolved = await credentials.resolve(ref);
      const value = typeof resolved === 'string' ? resolved : resolved?.value;
      if (typeof value === 'string' && value.length > 0) return value;
    }
    const fromEnv = envLookup(ref);
    return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : undefined;
  }

  /** Check credential presence without retaining its secret value. */
  async function hasCredential(ref) {
    if (credentials?.describe) {
      const info = await credentials.describe(ref);
      if (info?.configured === true) return true;
    }
    return (await readCredential(ref)) !== undefined;
  }

  /** Refresh cached credential presence (cheap, no network). */
  async function refresh(force = false) {
    if (!force && state.presenceCheckedAt > 0 && now() - state.presenceCheckedAt < config.presenceTtlMs) {
      return state;
    }
    try {
      const [firecrawl, deepSeek] = await Promise.all([
        hasCredential(config.apiKeyEnv),
        hasCredential(config.deepSeekApiKeyEnv),
      ]);
      state.firecrawlConfigured = firecrawl;
      state.deepSeekConfigured = deepSeek;
      state.presenceCheckedAt = now();
    } catch (error) {
      logger.warn?.('[firecrawl] credential presence check failed: %s', error?.message ?? error);
    }
    return state;
  }

  /** Notify provider that a credential reference changed (e.g. `.credentials.yaml` hot reload). */
  async function onCredentialUpdated(ref) {
    if (ref === config.apiKeyEnv) {
      state.rateLimitUntil = 0;
      state.rateLimitReason = '';
      clearQuotaBlock('credentials:updated', `Firecrawl credential (${ref}) updated; cleared quota/auth cooldown`);
    }
    if (ref === config.apiKeyEnv || ref === config.deepSeekApiKeyEnv) {
      await refresh(true);
    }
  }

  /**
   * Synchronous local usability check (no async race at cold boot): verifies valid
   * base URLs, timeouts, and configured credential reference names. Actual key
   * presence is reported asynchronously by `ready()`.
   */
  function available() {
    const firecrawlValid =
      isNonblank(config.apiKeyEnv)
      && isValidUrl(config.baseURL)
      && isPositiveInteger(config.searchLimit)
      && isPositiveInteger(config.searchTimeoutMs)
      && isPositiveInteger(config.fetchTimeoutMs)
      && isPositiveInteger(config.scrapeMaxChars)
      && isPositiveInteger(config.maxUrlLength);
    if (!firecrawlValid) return false;
    if (config.fallback === 'deepseek') {
      return isNonblank(config.deepSeekApiKeyEnv) && isValidUrl(config.deepSeekBaseURL);
    }
    return true;
  }

  /** Async credential readiness check (configuration only, no network). */
  async function ready() {
    await refresh();
    return state.firecrawlConfigured || (config.fallback === 'deepseek' && state.deepSeekConfigured);
  }

  /** One JSON HTTP request with `redirect: 'error'`, private timeout, and caller abort handling. */
  async function requestJSON(url, { method = 'POST', headers = {}, body, signal, timeoutMs, subject }) {
    if (signal?.aborted === true) {
      throw makeError(`${subject} was cancelled`, 'WEB_ABORTED', signal.reason);
    }
    const controller = new AbortController();
    let timedOut = false;
    const timerHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`${subject} timeout`));
    }, timeoutMs);
    timerHandle.unref?.();
    const onAbort = () => controller.abort(signal.reason ?? new Error(`${subject} aborted`));
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const init = {
        method,
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        signal: controller.signal,
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const response = await fetchImpl(url, init);
      const text = await response.text().catch(err => {
        if (signal?.aborted === true || isAbort(err)) throw err;
        return '';
      });
      let json;
      try {
        json = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      return { status: response.status, headers: response.headers, json, text };
    } catch (error) {
      if (signal?.aborted === true) throw makeError(`${subject} was cancelled`, 'WEB_ABORTED', error);
      if (timedOut || isAbort(error)) {
        throw makeError(`${subject} timed out after ${timeoutMs} ms`, 'WEB_PROVIDER_TIMEOUT', error);
      }
      throw makeError(`${subject} request failed: ${error?.message ?? error}`, 'WEB_TRANSPORT_ERROR', error);
    } finally {
      clearTimeout(timerHandle);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Classify a Firecrawl non-2xx or `success: false` answer into a routable failure. */
  function classifyFirecrawlFailure(status, json, headers, subject) {
    const code = typeof json?.code === 'string' ? json.code : '';
    const errText = typeof json?.error === 'string' ? json.error : '';
    const detail = [code, errText].filter(Boolean).join(': ');
    const statusLabel = status >= 400 ? `HTTP ${status}` : 'success=false';

    let kind = 'error';
    let headline = `${subject} failed`;
    let rateLimitMs = 0;

    if (status === 401) {
      kind = 'auth';
      headline = 'Firecrawl rejected the API key';
    } else if (status === 402) {
      kind = 'quota';
      headline = 'Firecrawl credits exhausted';
    } else if (status === 403 && /paid_plan_required/i.test(detail)) {
      kind = 'quota';
      headline = 'Firecrawl requires a paid plan';
    } else if (status === 429) {
      kind = 'rate_limit';
      headline = 'Firecrawl rate limited';
      const parsedRetry = parseRetryAfterMs(readHeader(headers, 'retry-after'), now());
      rateLimitMs =
        parsedRetry !== undefined
          ? Math.min(config.rateLimitMaxMs, Math.max(config.rateLimitMinMs, parsedRetry))
          : config.rateLimitCooldownMs;
    }

    const error = makeError(`${headline}: ${detail || statusLabel}`, 'WEB_PROVIDER_ERROR');
    error.kind = kind;
    error.httpStatus = status;
    error.rateLimitMs = rateLimitMs;
    return error;
  }

  async function requireFirecrawlKey() {
    const key = await readCredential(config.apiKeyEnv);
    if (!key) throw makeError(`No Firecrawl credential under ${config.apiKeyEnv}`, 'WEB_PROVIDER_CREDENTIAL_MISSING');
    state.firecrawlConfigured = true;
    return key;
  }

  /**
   * Free read-only `GET /v2/team/credit-usage` query (0 credits).
   * Returns `{ ok: true, data }` or `{ ok: false, status, error }`.
   */
  async function fetchCreditUsage(signal) {
    const key = await readCredential(config.apiKeyEnv);
    if (!key) {
      return { ok: false, status: 0, kind: 'missing', error: `No Firecrawl credential under ${config.apiKeyEnv}` };
    }
    try {
      const { status, json, text } = await requestJSON(`${config.baseURL}/v2/team/credit-usage`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${key}`,
          'user-agent': USER_AGENT,
        },
        signal,
        timeoutMs: config.creditCheckTimeoutMs,
        subject: 'Firecrawl credit usage',
      });
      if (status === 401) {
        return { ok: false, status, kind: 'auth', error: extractDeepSeekErrorMessage(json, text) || 'HTTP 401' };
      }
      if (status < 200 || status >= 300 || json?.success === false) {
        const msg = [typeof json?.code === 'string' ? json.code : '', typeof json?.error === 'string' ? json.error : '']
          .filter(Boolean)
          .join(': ');
        return { ok: false, status, kind: 'error', error: msg || `HTTP ${status}` };
      }
      const data = json?.data ?? {};
      const remainingCredits = typeof data.remainingCredits === 'number' && Number.isFinite(data.remainingCredits)
        ? data.remainingCredits
        : null;
      const planCredits = typeof data.planCredits === 'number' && Number.isFinite(data.planCredits)
        ? data.planCredits
        : null;
      const billingPeriodStart = typeof data.billingPeriodStart === 'string' ? data.billingPeriodStart : '';
      const billingPeriodEnd = typeof data.billingPeriodEnd === 'string' ? data.billingPeriodEnd : '';
      const checkedAt = new Date(now()).toISOString();

      state.credits = {
        remainingCredits,
        planCredits,
        billingPeriodStart,
        billingPeriodEnd,
        checkedAt,
      };
      return { ok: true, status, data: state.credits };
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'WEB_ABORTED') throw error;
      return { ok: false, status: 0, kind: 'error', error: error?.message ?? String(error) };
    }
  }

  /**
   * Single-flight synchronization with `/v2/team/credit-usage`.
   * - `mode === 'after-402'`: resolve exact `billingPeriodEnd` to block until reset.
   * - `mode === 'probe-reset'`: verify whether credits have actually reset after `quotaBlockedUntil`.
   * - `mode === 'manual'`: explicit status check (`firecrawl_status({ recheckCredits: true })`).
   */
  async function syncCreditUsage({ mode, reason = '', minResumeCredits = state.minResumeCredits, signal } = {}) {
    if (inFlightCreditSync) return inFlightCreditSync;

    const run = async () => {
      const result = await fetchCreditUsage(signal);
      if (disposed) return result;

      if (!result.ok) {
        if (result.kind === 'auth') {
          state.quotaKind = 'auth';
          state.quotaReason = `Firecrawl rejected the API key: ${result.error}`;
          state.quotaBlockedUntil = now() + config.authCooldownMs;
          record('quota:auth', state.quotaReason);
          await persistState();
          return result;
        }
        if (mode === 'after-402') {
          const delay = nextBackoffMs();
          state.quotaKind = 'quota';
          state.quotaReason = reason || 'Firecrawl credits exhausted';
          state.minResumeCredits = Math.max(1, minResumeCredits);
          state.quotaBlockedUntil = now() + delay;
          record('quota:backoff', `credit-usage failed (${result.error}); using DeepSeek for ${Math.round(delay / 60_000)} min`);
          await persistState();
        } else if (mode === 'probe-reset') {
          state.quotaBlockedUntil = now() + config.recheckAfterResetDelayMs;
          record('quota:probe-error', `reset probe failed (${result.error}); deferring ${Math.round(config.recheckAfterResetDelayMs / 60_000)} min`);
          await persistState();
        }
        return result;
      }

      const { remainingCredits, billingPeriodEnd } = result.data;
      const periodEndMs = billingPeriodEnd ? Date.parse(billingPeriodEnd) : NaN;
      const hasFutureReset = Number.isFinite(periodEndMs) && periodEndMs > now();
      const needed = Math.max(1, minResumeCredits);

      if (mode === 'after-402') {
        if (remainingCredits !== null && remainingCredits < needed) {
          state.quotaKind = 'quota';
          state.quotaReason = reason || 'Firecrawl credits exhausted';
          state.minResumeCredits = needed;
          if (hasFutureReset) {
            state.quotaBlockedUntil = periodEndMs + config.quotaResetBufferMs;
            state.backoffAttempts = 0;
            const untilIso = new Date(state.quotaBlockedUntil).toISOString();
            record('quota:scheduled-reset', `remaining=${remainingCredits}; paused until ${untilIso} (billingPeriodEnd=${billingPeriodEnd})`);
            logger.info?.('[firecrawl] credits exhausted (remaining=%d); using DeepSeek until %s', remainingCredits, untilIso);
          } else {
            const delay = nextBackoffMs();
            state.quotaBlockedUntil = now() + delay;
            record('quota:backoff', `remaining=${remainingCredits} with no future billingPeriodEnd; paused ${Math.round(delay / 60_000)} min`);
          }
          await persistState();
        } else {
          // 402 happened even though credit-usage still shows enough balance (e.g. billing lag or single costly call).
          state.quotaKind = 'quota';
          state.quotaReason = reason || 'Firecrawl returned HTTP 402';
          state.minResumeCredits = needed;
          state.quotaBlockedUntil = now() + config.transientQuotaCooldownMs;
          record('quota:transient', `402 received while credit-usage reports remaining=${remainingCredits}; paused ${Math.round(config.transientQuotaCooldownMs / 60_000)} min`);
          await persistState();
        }
        return result;
      }

      if (mode === 'probe-reset' || mode === 'manual') {
        if (remainingCredits !== null && remainingCredits >= needed) {
          if (state.quotaBlockedUntil > 0) {
            clearQuotaBlock('quota:reset', `Firecrawl credits available (${remainingCredits} remaining); resumed Firecrawl`);
          } else {
            await persistState();
          }
        } else if (remainingCredits !== null && remainingCredits < needed) {
          state.quotaKind = 'quota';
          state.minResumeCredits = needed;
          if (!state.quotaReason) state.quotaReason = 'Firecrawl credits exhausted';
          if (hasFutureReset) {
            state.quotaBlockedUntil = periodEndMs + config.quotaResetBufferMs;
            state.backoffAttempts = 0;
            record('quota:still-empty', `remaining=${remainingCredits}; next reset ${billingPeriodEnd}`);
          } else {
            state.quotaBlockedUntil = now() + config.recheckAfterResetDelayMs;
            record('quota:still-empty', `remaining=${remainingCredits} after billingPeriodEnd; rechecking in ${Math.round(config.recheckAfterResetDelayMs / 60_000)} min`);
          }
          await persistState();
        }
      }
      return result;
    };

    const promise = run().finally(() => {
      if (inFlightCreditSync === promise) inFlightCreditSync = null;
    });
    inFlightCreditSync = promise;
    return promise;
  }

  function highlightsToSummary(item) {
    const value = item?.highlights;
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    if (Array.isArray(value)) {
      const joined = value.filter(entry => typeof entry === 'string' && entry.trim().length > 0).join('\n');
      if (joined.length > 0) return joined;
    }
    return undefined;
  }

  /** `POST {base}/v2/search` -> normalized `WebSearchResult`. */
  async function firecrawlSearch(query, limit, signal) {
    const body = {
      query,
      limit,
      sources: [...config.searchSources],
      timeout: config.searchApiTimeoutMs,
      ...(config.includeDomains ? { includeDomains: [...config.includeDomains] } : {}),
      ...(config.excludeDomains ? { excludeDomains: [...config.excludeDomains] } : {}),
      ...(config.tbs ? { tbs: config.tbs } : {}),
      ...(config.country ? { country: config.country } : {}),
      ...(config.location ? { location: config.location } : {}),
      ...(config.scrapeContent ? { scrapeOptions: { formats: ['markdown'], onlyMainContent: config.onlyMainContent } } : {}),
    };
    const { status, headers, json, text } = await requestJSON(`${config.baseURL}/v2/search`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await requireFirecrawlKey()}`,
        'user-agent': USER_AGENT,
      },
      body,
      signal,
      timeoutMs: config.searchTimeoutMs,
      subject: 'Firecrawl search',
    });
    if (status < 200 || status >= 300 || json?.success === false) {
      throw classifyFirecrawlFailure(status, json, headers, 'Firecrawl search');
    }
    const data = json?.data ?? json;
    const webRows = Array.isArray(data?.web) ? data.web : Array.isArray(data) ? data : [];
    const newsRows = Array.isArray(data?.news) ? data.news : [];

    const mappedWeb = webRows
      .filter(row => isNonblank(row?.url))
      .map(row => {
        const snippet = clip(firstNonblank(row.markdown, row.description), config.maxCharsPerResult);
        const summary = highlightsToSummary(row);
        return {
          url: row.url,
          ...(isNonblank(row.title) ? { title: row.title } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(isNonblank(row.date) ? { publishedAt: row.date } : {}),
        };
      });

    const mappedNews = newsRows
      .filter(row => isNonblank(row?.url))
      .map(row => {
        const snippet = clip(firstNonblank(row.markdown, row.snippet, row.description), config.maxCharsPerResult);
        return {
          url: row.url,
          ...(isNonblank(row.title) ? { title: row.title } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
          ...(isNonblank(row.date) ? { publishedAt: row.date } : {}),
        };
      });

    const sources = [...mappedWeb, ...mappedNews];
    if (json?.success !== true && sources.length === 0) {
      throw makeError(`Firecrawl search returned no usable payload: ${text.slice(0, 200)}`, 'WEB_PROVIDER_ERROR');
    }
    return { sources, truncated: false };
  }

  /** `POST {base}/v2/scrape` -> normalized `WebFetchResult`. */
  async function firecrawlScrape(url, signal) {
    const body = {
      url,
      formats: [config.fetchFormat],
      onlyMainContent: config.onlyMainContent,
      maxAge: config.maxAgeMs,
      waitFor: config.waitForMs,
      mobile: config.mobile,
      blockAds: config.blockAds,
      proxy: config.proxy,
      timeout: config.fetchApiTimeoutMs,
    };
    const { status, headers, json, text } = await requestJSON(`${config.baseURL}/v2/scrape`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await requireFirecrawlKey()}`,
        'user-agent': USER_AGENT,
      },
      body,
      signal,
      timeoutMs: config.fetchTimeoutMs,
      subject: 'Firecrawl scrape',
    });
    if (status < 200 || status >= 300 || json?.success === false) {
      throw classifyFirecrawlFailure(status, json, headers, 'Firecrawl scrape');
    }
    const data = json?.data;
    if (data === undefined || data === null || typeof data !== 'object') {
      throw makeError(`Firecrawl scrape returned no data payload: ${text.slice(0, 200)}`, 'WEB_PROVIDER_ERROR');
    }
    const meta = data.metadata ?? {};
    const rawContent =
      config.fetchFormat === 'html'
        ? (typeof data.html === 'string' ? data.html : typeof data.markdown === 'string' ? data.markdown : undefined)
        : (typeof data.markdown === 'string' ? data.markdown : typeof data.html === 'string' ? data.html : undefined);
    if (rawContent === undefined) {
      throw makeError(`Firecrawl scrape returned no page content: ${text.slice(0, 200)}`, 'WEB_PROVIDER_ERROR');
    }
    const reportedStatus = Number(meta.statusCode);
    const finalUrl = firstNonblank(meta.url, meta.sourceURL, meta.uri) ?? url;
    const truncated = rawContent.length > config.scrapeMaxChars;
    const kind = config.fetchFormat === 'html' && typeof data.html === 'string'
      ? 'html'
      : typeof data.markdown === 'string'
        ? 'text'
        : 'html';

    return {
      url: finalUrl,
      statusCode: Number.isInteger(reportedStatus) && reportedStatus > 0 ? reportedStatus : 200,
      body: { kind, content: truncated ? rawContent.slice(0, config.scrapeMaxChars) : rawContent },
      truncated,
    };
  }

  /** Sliding-window QPS pacer matching official `@deepseek-ai/dsh-web-deepseek-api` (5 QPS). */
  async function waitForDeepSeekSearchSlot(signal) {
    const limit = config.deepSeekSearchRps;
    for (;;) {
      if (signal?.aborted === true) {
        throw makeError('DeepSeek Search API was cancelled', 'WEB_ABORTED', signal.reason);
      }
      const current = now();
      while (deepSeekSearchStarts.length > 0 && deepSeekSearchStarts[0] <= current - 1000) {
        deepSeekSearchStarts.shift();
      }
      if (deepSeekSearchStarts.length < limit) {
        deepSeekSearchStarts.push(current);
        return;
      }
      const waitMs = Math.max(1, deepSeekSearchStarts[0] + 1001 - current);
      await sleepImpl(waitMs, signal);
    }
  }

  /** DeepSeek official `/search` fallback -> normalized `WebSearchResult`. */
  async function deepSeekSearch(query, maxResults, signal) {
    const key = await readCredential(config.deepSeekApiKeyEnv);
    if (!key) {
      throw makeError(
        `No DeepSeek credential under ${config.deepSeekApiKeyEnv} for the fallback`,
        'WEB_PROVIDER_CREDENTIAL_MISSING',
      );
    }
    await waitForDeepSeekSearchSlot(signal);
    const count = Math.min(50, Math.max(1, maxResults ?? config.searchLimit));
    const question = boundedOriginalQuestion(typeof getOriginalQuestion === 'function' ? getOriginalQuestion() : undefined);
    const { status, json, text } = await requestJSON(`${config.deepSeekBaseURL}/search`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'user-agent': DEEPSEEK_USER_AGENT,
      },
      body: {
        query,
        count,
        need_content: false,
        ...(question !== undefined ? { ori_question: question } : {}),
      },
      signal,
      timeoutMs: config.deepSeekTimeoutMs,
      subject: 'DeepSeek Search API',
    });
    if (status < 200 || status >= 300) {
      const message = extractDeepSeekErrorMessage(json, text);
      throw makeError(`DeepSeek Search API failed: HTTP ${status}${message ? ` ${message}` : ''}`, 'WEB_PROVIDER_ERROR');
    }
    const rows = Array.isArray(json?.results) ? json.results : [];
    const sources = rows
      .filter(row => isNonblank(row?.url))
      .map(row => ({
        url: row.url,
        ...(isNonblank(row.title) ? { title: row.title } : {}),
        ...(isNonblank(row.snippet) ? { snippet: row.snippet } : {}),
        ...(isNonblank(row.summary) ? { summary: row.summary } : {}),
        ...(isNonblank(row.date) ? { publishedAt: row.date } : {}),
      }));
    return { sources, truncated: false };
  }

  /** DeepSeek official `/fetch` fallback -> normalized `WebFetchResult`. */
  async function deepSeekFetch(url, signal) {
    const key = await readCredential(config.deepSeekApiKeyEnv);
    if (!key) {
      throw makeError(
        `No DeepSeek credential under ${config.deepSeekApiKeyEnv} for the fallback`,
        'WEB_PROVIDER_CREDENTIAL_MISSING',
      );
    }
    const { status, json, text } = await requestJSON(`${config.deepSeekBaseURL}/fetch`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'user-agent': DEEPSEEK_USER_AGENT,
      },
      body: { url },
      signal,
      timeoutMs: config.deepSeekTimeoutMs,
      subject: 'DeepSeek Fetch API',
    });
    if (status < 200 || status >= 300) {
      const message = extractDeepSeekErrorMessage(json, text);
      throw makeError(`DeepSeek Fetch API failed: HTTP ${status}${message ? ` ${message}` : ''}`, 'WEB_PROVIDER_ERROR');
    }
    const content = typeof json?.content === 'string' ? json.content : undefined;
    if (content === undefined) {
      throw makeError(`DeepSeek Fetch API returned no content: ${text.slice(0, 200)}`, 'WEB_PROVIDER_ERROR');
    }
    const truncated = content.length > config.scrapeMaxChars;
    return {
      url,
      statusCode: 200,
      body: { kind: 'text', content: truncated ? content.slice(0, config.scrapeMaxChars) : content },
      truncated,
    };
  }

  /**
   * Core routing chain:
   *   1. Check credential availability.
   *   2. If a persisted quota/auth block is active and NOT matured -> skip Firecrawl (DeepSeek).
   *   3. If a persisted quota/auth block HAS matured -> free probe `/v2/team/credit-usage` first;
   *      resume Firecrawl only once credits are confirmed available.
   *   4. If short 429 rate-limit cooldown is active -> skip Firecrawl (DeepSeek).
   *   5. Otherwise try Firecrawl; on 402/403/401/429/5xx/timeout fall back to DeepSeek.
   */
  async function runChain(capability, runFirecrawl, runFallback, signal) {
    await refresh();

    if (!state.firecrawlConfigured && config.fallback !== 'deepseek') {
      throw makeError(
        `No Firecrawl credential under ${config.apiKeyEnv} and no fallback configured.`,
        'WEB_PROVIDER_CREDENTIAL_MISSING',
      );
    }
    if (!state.firecrawlConfigured && !state.deepSeekConfigured) {
      throw makeError(
        `No web credential: set ${config.apiKeyEnv} for Firecrawl or ${config.deepSeekApiKeyEnv} for the DeepSeek fallback.`,
        'WEB_PROVIDER_CREDENTIAL_MISSING',
      );
    }

    let failure;
    let skipReason = '';

    if (state.firecrawlConfigured) {
      // Check persisted quota/auth block
      if (state.quotaBlockedUntil > 0) {
        if (now() < state.quotaBlockedUntil) {
          state.counts.skippedQuota += 1;
          skipReason = `${state.quotaKind || 'quota'} blocked until ${new Date(state.quotaBlockedUntil).toISOString()}`;
          record(`${capability}:skip-quota`, skipReason);
        } else {
          // Billing reset time (or backoff deadline) reached: verify with free credit-usage before trying Firecrawl.
          await syncCreditUsage({ mode: 'probe-reset', minResumeCredits: state.minResumeCredits, signal });
          if (state.quotaBlockedUntil > now()) {
            state.counts.skippedQuota += 1;
            skipReason = `${state.quotaKind || 'quota'} still blocked until ${new Date(state.quotaBlockedUntil).toISOString()}`;
            record(`${capability}:skip-quota`, skipReason);
          }
        }
      }

      // Check short in-memory 429 rate-limit cooldown
      if (!skipReason && state.rateLimitUntil > now()) {
        state.counts.skippedRateLimit += 1;
        skipReason = `rate-limited until ${new Date(state.rateLimitUntil).toISOString()}`;
        record(`${capability}:skip-ratelimit`, skipReason);
      }

      if (!skipReason) {
        try {
          const result = await runFirecrawl();
          state.counts.firecrawl += 1;
          return result;
        } catch (error) {
          if (signal?.aborted === true || error?.code === 'WEB_ABORTED' || isAbort(error)) throw error;
          failure = error;
          state.counts.failures += 1;
          const kind = typeof error?.kind === 'string' ? error.kind : 'error';

          if (kind === 'quota') {
            state.counts.quotaEvents += 1;
            const minCredits = capability === 'search' ? 2 : 1;
            state.quotaKind = 'quota';
            state.quotaReason = error.message;
            state.minResumeCredits = Math.max(state.minResumeCredits, minCredits);
            // Set immediate provisional guard synchronously so concurrent sibling queries don't keep hitting 402.
            const guardUntil = now() + config.provisionalQuotaGuardMs;
            if (state.quotaBlockedUntil < guardUntil) state.quotaBlockedUntil = guardUntil;
            void syncCreditUsage({ mode: 'after-402', reason: error.message, minResumeCredits: state.minResumeCredits });
          } else if (kind === 'auth') {
            state.counts.quotaEvents += 1;
            state.quotaKind = 'auth';
            state.quotaReason = error.message;
            state.quotaBlockedUntil = now() + config.authCooldownMs;
            void persistState();
          } else if (kind === 'rate_limit') {
            const delay = error.rateLimitMs > 0 ? error.rateLimitMs : config.rateLimitCooldownMs;
            state.rateLimitUntil = now() + delay;
            state.rateLimitReason = error.message;
          }

          record(`${capability}:${kind}`, error.message);
          logger.warn?.('[firecrawl] %s unavailable, falling back to DeepSeek: %s', capability, error.message);
        }
      }
    }

    if (config.fallback !== 'deepseek') {
      throw failure ?? makeError(
        `Firecrawl is unavailable (${skipReason || 'not configured'}) and no fallback is configured.`,
        'WEB_PROVIDER_UNAVAILABLE',
      );
    }

    try {
      const result = await runFallback();
      state.counts.deepSeek += 1;
      if (failure !== undefined) state.counts.fallbacks += 1;
      return result;
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'WEB_ABORTED' || isAbort(error)) throw error;
      if (failure !== undefined) {
        error.message = `${failure.message}; DeepSeek fallback also failed: ${error.message}`;
      }
      throw error;
    }
  }

  const shared = { id: PROVIDER_ID, title: PROVIDER_TITLE, description: PROVIDER_DESCRIPTION, available, ready };

  return {
    search: {
      ...shared,
      async search(request, signal) {
        const limit = Math.min(DEFAULTS.searchLimitMax, Math.max(1, request?.maxResults ?? config.searchLimit));
        return runChain(
          'search',
          () => firecrawlSearch(request.query, limit, signal),
          () => deepSeekSearch(request.query, request?.maxResults, signal),
          signal,
        );
      },
    },
    fetch: {
      ...shared,
      async fetch(request, signal) {
        // Reject invalid / unsafe URLs locally BEFORE routing to either backend.
        assertFetchableUrl(request?.url, config.maxUrlLength, makeError);
        return runChain(
          'fetch',
          () => firecrawlScrape(request.url, signal),
          () => deepSeekFetch(request.url, signal),
          signal,
        );
      },
    },
    refresh,
    onCredentialUpdated,
    async recheckCredits(signal) {
      await refresh(true);
      return syncCreditUsage({ mode: 'manual', minResumeCredits: state.minResumeCredits, signal });
    },
    /** Await any in-flight background credit sync and disk writes (useful for tests & clean shutdown). */
    async flush() {
      if (inFlightCreditSync) await inFlightCreditSync.catch(() => {});
      await stateStore.flush();
    },
    /** Safe status snapshot for `firecrawl_status`: never contains any secret values. */
    status() {
      const current = now();
      const quotaRemainingMs = Math.max(0, state.quotaBlockedUntil - current);
      const rateLimitRemainingMs = Math.max(0, state.rateLimitUntil - current);
      const activeBackend =
        !state.firecrawlConfigured
          ? (config.fallback === 'deepseek' && state.deepSeekConfigured ? 'deepseek (no Firecrawl key)' : 'none')
          : quotaRemainingMs > 0
            ? (config.fallback === 'deepseek' ? `deepseek (${state.quotaKind || 'quota'} paused)` : 'paused')
            : rateLimitRemainingMs > 0
              ? (config.fallback === 'deepseek' ? 'deepseek (rate-limit cooldown)' : 'paused')
              : 'firecrawl';

      return {
        providerId: PROVIDER_ID,
        baseURL: config.baseURL,
        fallback: config.fallback,
        activeBackend,
        credentials: {
          firecrawlKey: state.firecrawlConfigured ? 'configured' : 'missing',
          deepSeekKey: state.deepSeekConfigured ? 'configured' : 'missing',
          offerable: state.firecrawlConfigured || (config.fallback === 'deepseek' && state.deepSeekConfigured),
        },
        quotaBlock: {
          active: quotaRemainingMs > 0,
          kind: quotaRemainingMs > 0 ? state.quotaKind : '',
          reason: quotaRemainingMs > 0 ? state.quotaReason : '',
          blockedUntil: quotaRemainingMs > 0 ? new Date(state.quotaBlockedUntil).toISOString() : null,
          remainingSeconds: Math.ceil(quotaRemainingMs / 1000),
        },
        rateLimitCooldown: {
          active: rateLimitRemainingMs > 0,
          reason: rateLimitRemainingMs > 0 ? state.rateLimitReason : '',
          remainingSeconds: Math.ceil(rateLimitRemainingMs / 1000),
        },
        credits: {
          remainingCredits: state.credits.remainingCredits,
          planCredits: state.credits.planCredits,
          billingPeriodStart: state.credits.billingPeriodStart || null,
          billingPeriodEnd: state.credits.billingPeriodEnd || null,
          checkedAt: state.credits.checkedAt || null,
        },
        stateFile: stateStore.path ?? null,
        counts: { ...state.counts },
        recentEvents: state.events.slice(-8),
      };
    },
    dispose() {
      disposed = true;
    },
  };
}
