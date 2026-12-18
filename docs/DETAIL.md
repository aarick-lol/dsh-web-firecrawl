# Firecrawl Web Search & Fetch

`dsh-web-firecrawl` is a DeepSeek Harness (DSH) Host plugin bundle that registers **Firecrawl** as the preferred backend for the built-in `web_search` and `web_fetch` tools (`ctx.web`), with **billing-cycle-aware automatic fallback** to the official **DeepSeek Search and Fetch APIs**.

## Why this bundle exists

In DSH, `ctx.web` chooses one provider per call and never retries a second provider when a request fails. This bundle wraps both capabilities inside one `firecrawl` provider so you get:

- **Firecrawl first**: `POST /v2/search` and `POST /v2/scrape` (clean Markdown, JS rendering, ad/banner blocking, anti-bot proxy handling, and cached reads via `maxAge`).
- **Billing-cycle reset awareness**: when Firecrawl returns `HTTP 402` (out of credits), the plugin immediately serves the call through DeepSeek and queries Firecrawl's free read-only `GET /v2/team/credit-usage` endpoint (0 credits) to learn the exact `billingPeriodEnd`. It persists that deadline to `$DSH_HOME/storages/web-firecrawl/state.json` so restarts never wipe the cooldown.
- **Zero wasted 402s before reset**: while blocked, every `web_search` and `web_fetch` goes straight to DeepSeek's official APIs without touching Firecrawl.
- **Automatic recovery after reset**: once `billingPeriodEnd + 5 min` arrives, the plugin verifies `remainingCredits > 0` via the free `credit-usage` endpoint before resuming Firecrawl. Updating `FIRECRAWL_API_KEY` in `.credentials.yaml` or calling `firecrawl_status({ recheckCredits: true })` can also resume immediately.

## Fallback rules

| Event | Behaviour |
| --- | --- |
| Invalid / non-HTTP(S) / credential-bearing URL | Rejected locally as `WEB_INVALID_URL` (no network call, no fallback) |
| Caller cancelled (`AbortSignal`) | Rethrown as `WEB_ABORTED` (no fallback) |
| `HTTP 402` out of credits / `403 paid_plan_required` | DeepSeek fallback immediately + query free `GET /v2/team/credit-usage` + persist block until `billingPeriodEnd + 5 min` |
| `HTTP 401` invalid key | DeepSeek fallback + persisted 6h auth cooldown (cleared immediately when `FIRECRAWL_API_KEY` changes) |
| `HTTP 429` rate / concurrency limit | DeepSeek fallback + short in-memory cooldown (honors `Retry-After`) |
| Other `4xx`/`5xx`, `200 + success: false`, timeout, transport error | DeepSeek fallback for this call only (no cooldown) |
| Target page HTTP `404`/`500` returned by Firecrawl (`200 + success: true`) | Returned faithfully as `WebFetchResult.statusCode` |

## Credentials

Enter your **Firecrawl API key** in the form below and click **Save key**. If `DEEPSEEK_API_KEY` is already configured, the plugin uses it for fallback. Otherwise, add your **DeepSeek API key** in the same form.

If the form does not appear after installing or enabling this plugin, restart DSH (or restart the DSH container) and reopen this page — the settings form is provided by a client module that DSH loads at startup.

DSH saves the keys in its credential store and applies them immediately. You can also supply keys through the launch environment.

## Diagnostics & switching back

- Call the read-only `firecrawl_status` tool to inspect the active backend, remaining credits, `billingPeriodEnd`, persisted block status, and routing counters (pass `{ recheckCredits: true }` to force a free credit check).
- Switching to another provider in **Plugins → Built-in plugin settings → Web search and fetch** writes to your profile's `cordis.patch.yml` (applied after this bundle layer), so your manual choice always wins and persists across restarts.
