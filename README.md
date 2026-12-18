<p align="center">
  <img src="assets/banner.png" alt="dsh-web-firecrawl — Firecrawl Web Search &amp; Fetch Plugin for DeepSeek Harness" width="100%" />
</p>

# dsh-web-firecrawl

English | [简体中文](README.zh.md)

A zero-dependency community plugin bundle built for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh` `0.2.x`) that makes **Firecrawl** the preferred backend for the built-in `web_search` and `web_fetch` tools (`ctx.web`), with **persistent billing-cycle credit reset awareness** and automatic fallback to the official **DeepSeek Search and Fetch APIs**.

---

## Highlights

- **Firecrawl `/v2` primary backend**
  - `web_search` → `POST /v2/search` (supports `web` and optional `news` sources, domain/time/geo filters, and optional inline Markdown scraping).
  - `web_fetch` → `POST /v2/scrape` (clean Markdown, `onlyMainContent`, `blockAds`, `maxAge` 2-day caching, `proxy: auto`).
  - Local URL safety validation (`WEB_INVALID_URL` for non-HTTP(S), over-long, or credential-bearing URLs), `redirect: 'error'` on all credentialed requests, `200 + success: false` detection, and faithful forwarding of target page `404`/`500` status codes.
- **Persistent billing-cycle quota tracking & auto-recovery**
  - On `HTTP 402` (credits exhausted) or `403 paid_plan_required`, the current call falls back immediately to DeepSeek while a deduplicated free `GET /v2/team/credit-usage` request (0 credits) fetches the exact `billingPeriodEnd`.
  - The pause deadline (`billingPeriodEnd + 5 min`) is persisted atomically to `$DSH_HOME/storages/web-firecrawl/state.json` (`0600`) so DSH restarts never wipe the cooldown.
  - Before reset: every `web_search` and `web_fetch` goes straight to DeepSeek's official APIs with zero wasted Firecrawl requests.
  - After reset: probes `GET /v2/team/credit-usage` first to confirm credits have refreshed, then automatically resumes Firecrawl.
  - Subscribes to `credentials/reference-updated`: updating `FIRECRAWL_API_KEY` in `$DSH_HOME/.credentials.yaml` clears quota/auth blocks immediately with no restart.
- **Production-grade DeepSeek official fallback**
  - Sliding-window **5 QPS** rate limiter matching `@deepseek-ai/dsh-web-deepseek-api` (safe under multi-query concurrent `web_search`).
  - `redirect: 'error'`, `ori_question` forwarding, nested JSON error extraction, and Firecrawl timeout budgets (`18s` fetch / `25s` search) sized inside `dsh-tool-web`'s `30s` / `60s` tool ceilings so fallback actually completes in time.
- **Built-in `firecrawl_status` diagnostic tool**
  - Inspects active backend, seam provider selection, credential presence (never leaks values), credit balance, `billingPeriodEnd`, active cooldowns, and routing counters.
  - Pass `{ "recheckCredits": true }` to run a free on-demand credit check and resume immediately after a manual top-up.
- **Zero dependencies & zero build step**
  - Pure ESM + Node built-ins (`Node >= 22.19.0`). Installs directly from GitHub with no pnpm build-script approvals required.
  - Lazy-loads DSH ESM packages inside `apply()` so cold-boot concurrent plugin loading never hits `ERR_REQUIRE_ESM_RACE_CONDITION`.

---

## Installation

### 1. Configure credentials

Add `FIRECRAWL_API_KEY` (and `DEEPSEEK_API_KEY` for fallback) under `refs:` in `$DSH_HOME/.credentials.yaml` (`chmod 600`, hot-reloaded without restarting DSH):

```yaml
version: 1
refs:
  FIRECRAWL_API_KEY: fc-your-firecrawl-key
  DEEPSEEK_API_KEY: sk-your-deepseek-key
```

> `$DSH_HOME/.env` and process environment variables also work as fallbacks.

### 2. Install the plugin bundle

**Option A — DSH Web UI (recommended)**

Open **Plugins → Add plugin** in DeepSeek Harness and enter:

```text
github:aarick-lol/dsh-web-firecrawl#main
```

**Option B — DSH CLI**

```sh
dsh plugin --profile web add "github:aarick-lol/dsh-web-firecrawl#main"
```

Then ensure `"dsh-web-firecrawl"` is listed under `dsh.profile.bundles` in `$DSH_HOME/profiles/web/package.json` and restart DSH:

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-web-firecrawl"
      ]
    }
  }
}
```

**Option C — Local checkout**

Clone outside any agent-writable workspace directory (for example `$DSH_HOME/local-plugins/web-firecrawl`), then link it:

```sh
git clone https://github.com/aarick-lol/dsh-web-firecrawl.git "$DSH_HOME/local-plugins/web-firecrawl"
dsh plugin --profile web add "link:$DSH_HOME/local-plugins/web-firecrawl"
```

> **Security note**: Never place executable Host plugin files inside an agent-writable workspace directory (such as `/workspace`). Keep local checkouts under `$DSH_HOME/local-plugins/`.

---

## Fallback & Reset Behaviour

| Firecrawl response | Behaviour |
| --- | --- |
| Invalid / non-HTTP(S) / credential-bearing URL | Rejected locally as `WEB_INVALID_URL` (no network call, no fallback) |
| Caller cancelled (`AbortSignal`) | Rethrown as `WEB_ABORTED` (no fallback, no cooldown) |
| `HTTP 402` out of credits / `403 paid_plan_required` | Immediate DeepSeek fallback + free `GET /v2/team/credit-usage` + persist block until `billingPeriodEnd + 5 min` |
| `HTTP 401` invalid API key | DeepSeek fallback + persisted 6h auth cooldown (cleared immediately when `FIRECRAWL_API_KEY` changes) |
| `HTTP 429` rate / concurrency limit | DeepSeek fallback + short in-memory cooldown (honors `Retry-After`) |
| Other `4xx`/`5xx`, `200 + success: false`, timeout, network error | DeepSeek fallback for this call only (no cooldown) |
| Target page `404`/`500` (`200 + success: true`) | Returned faithfully as `WebFetchResult.statusCode` |

To switch back manually at any time, pick another provider in **Plugins → Built-in plugin settings → Web search and fetch** (writes to your profile's `cordis.patch.yml`, which always takes precedence over this bundle layer and persists across restarts), or disable/remove the bundle.

---

## Optional Configuration

Defaults work out of the box. Override any setting in `$DSH_HOME/profiles/web/cordis.patch.yml`:

```yaml
- id: web-firecrawl
  config:
    searchSources: [web]      # or [web, news]
    scrapeContent: false      # true scrapes every search result (higher credit cost)
    maxAgeMs: 172800000       # Firecrawl scrape cache age in ms (0 = always fresh)
    blockAds: true            # strip ads & cookie banners
    proxy: auto               # auto | basic | stealth
    fallback: deepseek        # deepseek | none
```

Environment variable knobs (launch environment or `$DSH_HOME/.env`):

| Variable | Default | Effect |
| --- | --- | --- |
| `FIRECRAWL_BASE_URL` | `https://api.firecrawl.dev` | Firecrawl API origin (`/v2` suffix accepted) |
| `FIRECRAWL_API_KEY_REF` | `FIRECRAWL_API_KEY` | Credential reference for Firecrawl |
| `DSH_FIRECRAWL_FALLBACK` | `deepseek` | Set `none` to disable DeepSeek fallback |
| `DSH_DEEPSEEK_WEB_BASE_URL` | derived | DeepSeek Search/Fetch base URL |
| `DSH_DEEPSEEK_WEB_API_KEY_REF` | `DEEPSEEK_API_KEY` | Credential reference for DeepSeek fallback |

---

## Development & Testing

```sh
npm run check
npm test
```

All 19 unit and lifecycle tests run completely offline with injected clocks, stubs, and temporary state files (zero network calls, zero credits spent).

## Persistence & Recovery

- Quota/reset state is stored in `$DSH_HOME/storages/web-firecrawl/state.json` (`0600`).
- Deleting or losing `state.json` is non-destructive: the plugin starts clean and re-discovers `billingPeriodEnd` automatically on the next `402` or `firecrawl_status({ recheckCredits: true })`.

## Disclaimer & License

This is an independent community plugin compatible with DeepSeek Harness and is not officially affiliated with or endorsed by DeepSeek AI or Firecrawl.

[MIT](LICENSE)
