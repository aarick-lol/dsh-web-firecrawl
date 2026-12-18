# Firecrawl 网页搜索与抓取

`dsh-web-firecrawl` 是面向 DeepSeek Harness（DSH）0.2.x 的 Host 插件包：将内置 `web_search` 与 `web_fetch` 的首选后端切为 **Firecrawl**，并在额度耗尽或异常时**自动无感切换至 DeepSeek 官方搜索 / 抓取 API**，待账期重置后自动恢复。

## 核心能力

- **优先 Firecrawl `/v2`**：搜索走 `POST /v2/search`，抓取走 `POST /v2/scrape`（默认返回纯净 Markdown、支持 JS 渲染、广告过滤、`maxAge` 2 天缓存加速与反爬代理）。
- **按真实账期持久化熔断**：遇到 `HTTP 402`（额度用尽）时，本次请求立即切到 DeepSeek 兜底，同时后台调用 Firecrawl 免费只读接口 `GET /v2/team/credit-usage`（消耗 0 credits）获取精确的 `billingPeriodEnd`，并将截止时间持久化保存到 `$DSH_HOME/storages/web-firecrawl/state.json`——即使容器重启也不会丢失熔断状态。
- **重置前全程直走 DeepSeek**：在到达 `billingPeriodEnd + 5 分钟` 之前，所有搜索和抓取直接走 DeepSeek 官方 API，不再反复撞 Firecrawl 402。
- **重置后自动验余额恢复**：到达重置时间后，先通过免费的 `credit-usage` 接口确认 `remainingCredits > 0` 再自动切回 Firecrawl；若中途充值或更换 Key，可通过热更新 `.credentials.yaml` 或调用 `firecrawl_status({ recheckCredits: true })` 立即恢复。

## 路由与回退规则

| 场景 | 行为 |
| --- | --- |
| 非法 URL / 非 `http(s)` / 带内嵌账号密码 URL | 本地直接拒绝 `WEB_INVALID_URL`（不发请求、不回退） |
| 调用方取消（`AbortSignal`） | 直接抛出 `WEB_ABORTED`（不回退、不冷却） |
| `HTTP 402` 额度耗尽 / `403 paid_plan_required` | 立即回退 DeepSeek + 查免费 `/v2/team/credit-usage` + 持久化熔断至 `billingPeriodEnd + 5 min` |
| `HTTP 401` Key 无效 | 回退 DeepSeek + 持久化 6 小时冷却（更新 `FIRECRAWL_API_KEY` 后立刻解除） |
| `HTTP 429` 限流 / 并发超限 | 回退 DeepSeek + 内存短冷却（优先遵循 `Retry-After` 响应头） |
| 其他 4xx/5xx、`200 + success: false`、超时、网络错误 | 仅本次回退 DeepSeek，不进入冷却 |
| 目标网站自身返回 404/500（Firecrawl `200 + success: true`） | 原样返回目标状态码与页面内容 |

## 凭据配置

在本页下方的表单中填写 **Firecrawl API Key**，然后点击 **保存密钥**。如果已配置 `DEEPSEEK_API_KEY`，插件会复用它作为回退凭据。否则，请在同一页面填写 **DeepSeek API Key**。

如果安装或启用插件后没有看到表单，请重启 DSH（或重启运行 DSH 的容器）后重新打开本页——设置表单由 DSH 启动时加载的前端模块提供。

DSH 会将密钥保存到自己的凭据库，保存后即时生效。也可以通过启动环境提供密钥。

## 状态自检与切换

- 调用只读工具 `firecrawl_status` 可查看当前生效后端、剩余 credits、账期重置时间、熔断倒计时与路由统计；传 `{ recheckCredits: true }` 可立即发起一次免费的余额核验。
- 在 **插件 → 内置插件设置 → 网页搜索与抓取** 手动切回其他后端会写入你的 profile `cordis.patch.yml`（优先级高于本 bundle 层），重启后也会保持你的手动选择。
