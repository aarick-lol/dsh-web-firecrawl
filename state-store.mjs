/**
 * Atomic JSON persistence for Firecrawl quota / billing-reset state.
 *
 * Stored under `$DSH_HOME/storages/web-firecrawl/state.json` by default so an
 * exhausted monthly quota survives harness restarts and avoids hammering
 * Firecrawl with HTTP 402 calls until `billingPeriodEnd` passes.
 *
 * Zero external dependencies: Node built-ins only.
 * @module dsh-web-firecrawl/state-store
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const STATE_VERSION = 1;

/** Resolve the DSH home directory from `$DSH_HOME` or `~/.dsh`. */
export function resolveDshHome(env = process.env) {
  const explicit = env?.DSH_HOME;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return explicit.trim();
  }
  return join(homedir(), '.dsh');
}

/** Default path for persisted quota/reset state. */
export function defaultStatePath(env = process.env) {
  return join(resolveDshHome(env), 'storages', 'web-firecrawl', 'state.json');
}

function emptyState() {
  return {
    version: STATE_VERSION,
    quotaBlockedUntil: 0,
    quotaKind: '',
    quotaReason: '',
    minResumeCredits: 1,
    backoffAttempts: 0,
    billingPeriodStart: '',
    billingPeriodEnd: '',
    remainingCredits: null,
    planCredits: null,
    checkedAt: '',
    updatedAt: '',
  };
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function normalizeNullableNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeString(value) {
  return typeof value === 'string' ? value : '';
}

/** Sanitize a parsed JSON object into the canonical persisted shape. */
export function normalizePersistedState(raw) {
  const base = emptyState();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return base;
  const quotaBlockedUntil = parseTimestampMs(raw.quotaBlockedUntil);
  const quotaKind = raw.quotaKind === 'quota' || raw.quotaKind === 'auth' ? raw.quotaKind : '';
  const minResumeCredits =
    typeof raw.minResumeCredits === 'number' && Number.isInteger(raw.minResumeCredits) && raw.minResumeCredits >= 1
      ? raw.minResumeCredits
      : 1;
  const backoffAttempts =
    typeof raw.backoffAttempts === 'number' && Number.isInteger(raw.backoffAttempts) && raw.backoffAttempts >= 0
      ? raw.backoffAttempts
      : 0;
  return {
    version: STATE_VERSION,
    quotaBlockedUntil,
    quotaKind: quotaBlockedUntil > 0 ? quotaKind : '',
    quotaReason: quotaBlockedUntil > 0 ? normalizeString(raw.quotaReason) : '',
    minResumeCredits,
    backoffAttempts,
    billingPeriodStart: normalizeString(raw.billingPeriodStart),
    billingPeriodEnd: normalizeString(raw.billingPeriodEnd),
    remainingCredits: normalizeNullableNumber(raw.remainingCredits),
    planCredits: normalizeNullableNumber(raw.planCredits),
    checkedAt: normalizeString(raw.checkedAt),
    updatedAt: normalizeString(raw.updatedAt),
  };
}

/** Serialize canonical state to human-readable JSON (ISO timestamps for easy inspection). */
export function serializePersistedState(state) {
  const normalized = normalizePersistedState(state);
  return JSON.stringify(
    {
      version: STATE_VERSION,
      quotaBlockedUntil: normalized.quotaBlockedUntil > 0 ? new Date(normalized.quotaBlockedUntil).toISOString() : null,
      quotaKind: normalized.quotaKind || null,
      quotaReason: normalized.quotaReason || null,
      minResumeCredits: normalized.minResumeCredits,
      backoffAttempts: normalized.backoffAttempts,
      billingPeriodStart: normalized.billingPeriodStart || null,
      billingPeriodEnd: normalized.billingPeriodEnd || null,
      remainingCredits: normalized.remainingCredits,
      planCredits: normalized.planCredits,
      checkedAt: normalized.checkedAt || null,
      updatedAt: normalized.updatedAt || null,
    },
    null,
    2,
  ) + '\n';
}

/**
 * Create a serialized, atomic JSON state store.
 * Pass `filePath: null` to create an in-memory no-op store for tests.
 */
export function createQuotaStateStore({ filePath, logger = console } = {}) {
  const resolvedPath = filePath === undefined ? defaultStatePath() : filePath;
  let writeChain = Promise.resolve();

  function loadSync() {
    if (!resolvedPath) return emptyState();
    try {
      if (!existsSync(resolvedPath)) return emptyState();
      const rawText = readFileSync(resolvedPath, 'utf8');
      if (rawText.trim().length === 0) return emptyState();
      return normalizePersistedState(JSON.parse(rawText));
    } catch (error) {
      logger?.warn?.('[firecrawl] failed to read persisted state at %s (%s); starting clean', resolvedPath, error?.message ?? error);
      return emptyState();
    }
  }

  function save(snapshot) {
    if (!resolvedPath) return Promise.resolve();
    const payload = serializePersistedState(snapshot);
    const run = async () => {
      const dir = dirname(resolvedPath);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = join(dir, `.state-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
      try {
        await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmp, 0o600).catch(() => {});
        await rename(tmp, resolvedPath);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        logger?.warn?.('[firecrawl] failed to persist state to %s: %s', resolvedPath, error?.message ?? error);
      }
    };
    writeChain = writeChain.then(run, run);
    return writeChain;
  }

  function ensureDirSync() {
    if (!resolvedPath) return;
    try {
      mkdirSync(dirname(resolvedPath), { recursive: true, mode: 0o700 });
    } catch {
      /* handled lazily on save */
    }
  }

  return {
    path: resolvedPath,
    loadSync,
    save,
    ensureDirSync,
    flush: () => writeChain,
  };
}
