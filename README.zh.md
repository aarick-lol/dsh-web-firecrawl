<p align="center">
  <img src="assets/banner.png" alt="dsh-web-firecrawl — 适用于 DeepSeek Harness 的 Firecrawl 网页搜索与抓取插件" width="100%" />
</p>

# dsh-web-firecrawl

[English](README.md) | 简体中文

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh` `0.2.x`）的零依赖社区插件包：将内置 `web_search` 与 `web_fetch` 工具（`ctx.web`）的首选后端切换为 **Firecrawl**，并具备**按真实账期持久化熔断与重置恢复**能力——额度用尽期间自动无感切回 **DeepSeek 官方搜索与抓取 API**，待账期重置并确认余额恢复后再自动切回 Firecrawl。

---

## 核心特性

- **Firecrawl `/v2` 主后端**
  - `web_search` → `POST /v2/search`（支持 `web` 与可选 `news` 双源、域名/时间/地区过滤及可选行内 Markdown 抓取）。
  - `web_fetch` → `POST /v2/scrape`（纯净 Markdown、去导航栏 `onlyMainContent`、去广告弹窗 `blockAds`、`maxAge` 2 天缓存加速与 `proxy: auto` 反爬代理）。
  - 内置本地 URL 安全校验（拦截非 `http(s)`、超长、含内嵌账号密码的 URL，直接返回 `WEB_INVALID_URL` 且不回退）、所有带密钥请求强制 `redirect: 'error'`、捕获 `200 + success: false` 隐性失败，并原样保留目标网页的 `404`/`500` 状态码。
- **按账期持久化熔断与自动恢复**
  - 遇到 `HTTP 402`（credits 耗尽）或 `403 paid_plan_required` 时，本次请求立即切到 DeepSeek 完成返回，同时单飞合并调用 Firecrawl 免费只读接口 `GET /v2/team/credit-usage`（消耗 0 credits）获取精确的 `billingPeriodEnd`。
  - 将熔断截止时间（`billingPeriodEnd + 5 分钟`）原子持久化至 `$DSH_HOME/storages/web-firecrawl/state.json`（`0600`），DSH 重启不会丢失状态。
  - **重置之前**：所有 `web_search` / `web_fetch` 直接走 DeepSeek 官方服务，零无效 Firecrawl 请求。
  - **重置之后**：到达截止时间先调用免费的 `credit-usage` 确认余额恢复，再自动切回 Firecrawl。
  - 监听 `credentials/reference-updated` 事件：在 `$DSH_HOME/.credentials.yaml` 热更新 `FIRECRAWL_API_KEY` 后立即解除熔断/鉴权冷却，无需重启。
- **对齐官方标准的 DeepSeek 回退链路**
  - 内置与 `@deepseek-ai/dsh-web-deepseek-api` 一致的 **5 QPS** 滑动窗口限流器，避免多 query 并发搜索撞 429。
  - 强制 `redirect: 'error'`、附带 `ori_question` 提升检索相关性、完整解析嵌套 JSON 错误体；Firecrawl 单次抓取超时压至 `18s`（搜索 `25s`），在 `dsh-tool-web` 的 `30s` / `60s` 工具预算内为 DeepSeek 回退留足时间。
- **内置只读诊断工具 `firecrawl_status`**
  - 随时查看当前生效后端、Web Seam 钉选状态、凭据是否就绪（永不输出密钥值）、剩余 credits、账期重置时间 `billingPeriodEnd`、熔断倒计时与路由统计。
  - 传入 `{ "recheckCredits": true }` 可随时免费探活余额；中途充值后可一键提前恢复 Firecrawl。
- **零依赖、免构建、冷启动安全**
  - 纯 ESM + Node 内置模块（`Node >= 22.19.0`），直接从 GitHub 安装无需审批 pnpm 构建脚本。
  - 在 `apply()` 内按需延迟加载 DSH ESM 包，彻底规避 Cordis 冷启动并发加载时的 `ERR_REQUIRE_ESM_RACE_CONDITION`。

---

## 安装步骤

### 1. 配置凭据

在 `$DSH_HOME/.credentials.yaml`（`chmod 600`，支持热重载免重启）的 `refs:` 下添加 `FIRECRAWL_API_KEY`（以及用于回退的 `DEEPSEEK_API_KEY`）：

```yaml
version: 1
refs:
  FIRECRAWL_API_KEY: fc-你的Firecrawl密钥
  DEEPSEEK_API_KEY: sk-你的DeepSeek密钥
```

> 也可通过 `$DSH_HOME/.env` 或进程环境变量提供，作为凭据库的后备层。

### 2. 安装插件包

**方式 A — DSH 网页端直接安装（推荐）**

打开 DeepSeek Harness 的 **插件 → 添加插件**，输入：

```text
github:aarick-lol/dsh-web-firecrawl#main
```

**方式 B — DSH CLI 安装**

```sh
dsh plugin --profile web add "github:aarick-lol/dsh-web-firecrawl#main"
```

确认 `$DSH_HOME/profiles/web/package.json` 的 `dsh.profile.bundles` 中包含 `"dsh-web-firecrawl"`，然后重启 DSH：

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

**方式 C — 本地目录链接安装**

将仓库克隆到 Agent 沙箱不可写的目录（例如 `$DSH_HOME/local-plugins/web-firecrawl`），然后链接安装：

```sh
git clone https://github.com/aarick-lol/dsh-web-firecrawl.git "$DSH_HOME/local-plugins/web-firecrawl"
dsh plugin --profile web add "link:$DSH_HOME/local-plugins/web-firecrawl"
```

> **安全提示**：切勿将可执行的 Host 插件目录放在 Agent 可写的工作区（如 `/workspace`）内，请统一存放在 `$DSH_HOME/local-plugins/`。

---

## 路由与回退规则

| Firecrawl 返回情况 | 插件行为 |
| --- | --- |
| 非法 URL / 非 `http(s)` / 含内嵌账号密码 URL | 本地直接拒绝 `WEB_INVALID_URL`（不发网络请求、不回退） |
| 调用方主动取消（`AbortSignal`） | 直接抛出 `WEB_ABORTED`（不回退、不进入冷却） |
| `HTTP 402` 额度用尽 / `403 paid_plan_required` | 立即回退 DeepSeek + 免费查 `GET /v2/team/credit-usage` + 持久化熔断至 `billingPeriodEnd + 5 分钟` |
| `HTTP 401` API Key 无效 | 回退 DeepSeek + 持久化 6 小时冷却（更新 `FIRECRAWL_API_KEY` 后立即解除） |
| `HTTP 429` 限流 / 并发超限 | 回退 DeepSeek + 内存短冷却（优先遵循 `Retry-After` 响应头） |
| 其他 `4xx`/`5xx`、`200 + success: false`、超时、网络错误 | 仅本次回退 DeepSeek，不进入冷却 |
| 目标网站自身返回 `404`/`500`（Firecrawl `200 + success: true`） | 原样返回目标状态码与页面内容 |

随时可在 **插件 → 内置插件设置 → 网页搜索与抓取** 手动切回其他后端（写入 profile 的 `cordis.patch.yml`，优先级高于本 bundle 层且重启后保持生效），或直接在插件页停用/卸载本插件。

---

## 可选配置

默认开箱即用，如需微调，可在 `$DSH_HOME/profiles/web/cordis.patch.yml` 中按需覆写：

```yaml
- id: web-firecrawl
  config:
    searchSources: [web]      # 可选 [web, news]
    scrapeContent: false      # 设为 true 会顺带抓取每条搜索结果（额度消耗更高）
    maxAgeMs: 172800000       # Firecrawl 抓取缓存有效期（毫秒），0 表示每次实时抓
    blockAds: true            # 过滤广告与 Cookie 弹窗
    proxy: auto               # auto | basic | stealth
    fallback: deepseek        # deepseek | none
```

环境变量覆写项（启动环境或 `$DSH_HOME/.env`）：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `FIRECRAWL_BASE_URL` | `https://api.firecrawl.dev` | Firecrawl API 根地址（带或不带 `/v2` 均可） |
| `FIRECRAWL_API_KEY_REF` | `FIRECRAWL_API_KEY` | Firecrawl 凭据引用名 |
| `DSH_FIRECRAWL_FALLBACK` | `deepseek` | 设为 `none` 可关闭 DeepSeek 自动回退 |
| `DSH_DEEPSEEK_WEB_BASE_URL` | 自动推导 | DeepSeek Search/Fetch API 地址 |
| `DSH_DEEPSEEK_WEB_API_KEY_REF` | `DEEPSEEK_API_KEY` | DeepSeek 回退凭据引用名 |

---

## 本地校验与测试

```sh
npm run check
npm test
```

全部 19 项单测均完全离线运行（注入时钟、桩函数与临时状态目录），零网络请求、零额度消耗。

## 状态持久化与恢复

- 账期熔断状态保存在 `$DSH_HOME/storages/web-firecrawl/state.json`（`0600`）。
- 即使该文件被删或丢失也不影响运行：插件会以干净状态启动，并在下一次遇到 `402` 或调用 `firecrawl_status({ recheckCredits: true })` 时自动重新获取 `billingPeriodEnd`。

## 声明与开源协议

本项目为兼容 DeepSeek Harness 的独立社区插件，与 DeepSeek AI 及 Firecrawl 官方无隶属或背书关系。

[MIT](LICENSE)
