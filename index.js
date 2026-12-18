/**
 * DSH Host plugin bundle (`dsh-web-firecrawl`):
 *
 * Registers Firecrawl-backed `web_search` and `web_fetch` providers on `ctx.web`
 * with persistent billing-cycle credit reset awareness and automatic DeepSeek
 * Search / Fetch API fallback, plus a read-only `firecrawl_status` diagnostic tool.
 *
 * Important boot-safety invariant:
 *   Harness ESM packages (`@deepseek-ai/dsh-web`, `@deepseek-ai/dsh-tools`) are
 *   resolved lazily INSIDE `apply()` — NEVER at module top-level — to avoid
 *   Node's `ERR_REQUIRE_ESM_RACE_CONDITION` during Cordis's concurrent plugin
 *   `Promise.all(import(...))` cold boot.
 *
 * @module dsh-web-firecrawl
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PROVIDER_ID, PROVIDER_TITLE, createFirecrawlWebProvider } from './provider.mjs';

const DEFAULT_HARNESS_ENTRY = '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js';
const WEB_ROW_ID = 'web';

function resolveHarnessEntry() {
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR.trim().length > 0) {
    return join(process.env.DSH_INSTALL_DIR.trim(), 'lib', 'bin.js');
  }
  return DEFAULT_HARNESS_ENTRY;
}

/**
 * Resolve a DSH harness package lazily at activation time (when injected
 * services have already finished loading their ESM modules).
 */
function loadHarnessPackage(pkgName, logger, harnessEntry = resolveHarnessEntry()) {
  try {
    return createRequire(harnessEntry)(pkgName);
  } catch (error) {
    logger?.warn?.('[firecrawl] failed to load %s from %s: %s', pkgName, harnessEntry, error?.message ?? error);
    return undefined;
  }
}

function optionalService(ctx, serviceName) {
  try {
    return ctx.get(serviceName);
  } catch {
    return undefined;
  }
}

/** Read the web seam's current provider selection for `firecrawl_status`. */
function readSeamSelection(ctx) {
  const editor = optionalService(ctx, 'configEditor');
  try {
    const entry = editor?.entries?.().find(item => item?.options?.id === WEB_ROW_ID);
    const config = entry?.options?.config ?? {};
    return {
      searchProvider: config.searchProvider ?? '(auto)',
      fetchProvider: config.fetchProvider ?? '(auto)',
    };
  } catch {
    return { searchProvider: '(unknown)', fetchProvider: '(unknown)' };
  }
}

/** Read the latest user prompt from the active initiating session (for DeepSeek `ori_question`). */
function readLatestUserQuestion(ctx) {
  try {
    const session = optionalService(ctx, 'agents')?.currentInitiator()?.session;
    const messages = session?.deriveMessages?.();
    if (!Array.isArray(messages)) return undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message?.role === 'user' && message?.source?.kind === 'user' && Array.isArray(message.content)) {
        const text = message.content
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('\n');
        if (text.trim().length > 0) return text;
      }
    }
  } catch {
    /* optional enhancement only */
  }
  return undefined;
}

const stringOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
};

export const name = 'web-firecrawl';
export const inject = ['web', 'credentials', 'tools'];

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console;
  const harnessEntry = typeof config?.harnessEntry === 'string' ? config.harnessEntry : resolveHarnessEntry();

  // Lazy-load inside apply() after Cordis has injected `web` and `tools`.
  const dshWeb = loadHarnessPackage('@deepseek-ai/dsh-web', logger, harnessEntry);
  const dshTools = loadHarnessPackage('@deepseek-ai/dsh-tools', logger, harnessEntry);

  const makeError = (message, code, cause) => {
    if (dshWeb?.WebError) {
      try {
        return new dshWeb.WebError(message, code, cause === undefined ? undefined : { cause });
      } catch {
        /* fall through to plain Error with code */
      }
    }
    const error = new Error(message);
    error.code = code;
    if (cause !== undefined) error.cause = cause;
    return error;
  };

  const launchEnv = optionalService(ctx, 'launchEnvironment');
  const envLookup = varName => {
    const fromSnapshot = launchEnv?.get?.(varName)?.value;
    if (typeof fromSnapshot === 'string' && fromSnapshot.trim().length > 0) return fromSnapshot.trim();
    const fromProcess = process.env[varName];
    return typeof fromProcess === 'string' && fromProcess.trim().length > 0 ? fromProcess.trim() : undefined;
  };

  const provider = createFirecrawlWebProvider({
    credentials: ctx.credentials,
    logger,
    makeError,
    envLookup,
    getOriginalQuestion: () => readLatestUserQuestion(ctx),
    config: config ?? {},
  });

  ctx.effect(() => {
    let offSearch;
    let offFetch;
    try {
      offSearch = ctx.web.registerSearchProvider(provider.search);
      offFetch = ctx.web.registerFetchProvider(provider.fetch);
      logger.info?.('[firecrawl] registered "%s" search + fetch providers on ctx.web', PROVIDER_ID);
    } catch (error) {
      logger.error?.('[firecrawl] provider registration failed: %s', error?.message ?? error);
      return;
    }

    // React immediately when credentials change in `.credentials.yaml` or Settings UI.
    let offCredUpdate;
    if (typeof ctx.on === 'function') {
      try {
        offCredUpdate = ctx.on('credentials/reference-updated', ref => {
          void provider.onCredentialUpdated(ref);
        });
      } catch (error) {
        logger.warn?.('[firecrawl] could not subscribe to credentials/reference-updated: %s', error?.message ?? error);
      }
    }

    let offTool;
    if (dshTools?.defineTool) {
      try {
        offTool = ctx.tools.register(
          dshTools.defineTool({
            name: 'firecrawl_status',
            description:
              `Report the ${PROVIDER_TITLE} web provider state for web_search / web_fetch: `
              + 'active backend, pinned seam providers, credential presence (no values), '
              + 'persisted quota block / billingPeriodEnd reset time, credit balance, and routing counters.',
            parameters: {
              refresh: {
                type: 'boolean',
                description: 'Re-check credential presence before answering (default true).',
              },
              recheckCredits: {
                type: 'boolean',
                description:
                  'Query the free GET /v2/team/credit-usage endpoint (0 credits) to refresh remaining credits '
                  + 'and billingPeriodEnd; clears an active quota block if credits have reset or been topped up (default false).',
              },
            },
            output: stringOutput,
            isConcurrencySafe: () => true,
            async execute(args, exec) {
              if (args?.recheckCredits === true) {
                await provider.recheckCredits(exec?.signal);
              } else {
                await provider.refresh(args?.refresh !== false);
              }
              return JSON.stringify(
                {
                  ...provider.status(),
                  seam: readSeamSelection(ctx),
                },
                null,
                2,
              );
            },
          }),
        );
      } catch (error) {
        logger.warn?.('[firecrawl] could not register firecrawl_status tool: %s', error?.message ?? error);
      }
    } else {
      logger.warn?.('[firecrawl] @deepseek-ai/dsh-tools unavailable; firecrawl_status tool not registered');
    }

    void provider.refresh(true);

    return () => {
      offTool?.();
      offCredUpdate?.();
      offFetch?.();
      offSearch?.();
      provider.dispose();
    };
  });
}
