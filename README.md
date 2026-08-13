# Token Usage Proxy

> Localhost-only multi-provider token usage gateway, dashboard, balance monitor, Token Guard, and optional Windows tray monitor.

[中文](#中文) · [English](#english)

## 中文

Token Usage Proxy 是一个运行在本机的 OpenAI-compatible 网关，用于统一代理多个上游线路，并记录脱敏后的请求用量统计。

### 主要能力

- 固定绑定 `127.0.0.1`，默认端口 `8787`，不主动暴露到局域网或公网；
- 支持多个上游服务商线路和来源路由；
- 兼容 OpenAI 风格的 `/v1/chat/completions`、流式 SSE 转发；
- 仪表盘展示请求数、Token、缓存、成功率、延迟、模型/来源维度；
- DeepSeek、NewAPI、Sub2API 等余额适配器；
- 按来源隔离的 Token Guard，可按请求数、未缓存 Token 和请求体大小熔断；
- supervisor + worker 平滑重载，尽量不中断在途 HTTP/SSE 请求；
- 可选 .NET WPF Windows 托盘/悬浮监控 App。

### 快速开始（Node.js）

要求：Node.js 20+。

```powershell
npm run check
node server.js
```

打开：<http://127.0.0.1:8787/>

首次启动会在 `data/` 创建本机配置。也可以先复制示例配置：

```powershell
Copy-Item data/config.example.json data/config.json
node server.js
```

然后在网页端配置上游线路和 API Key。API Key、登录会话、Cookie、PAT 不应写入 Git，也不应粘贴到 Issue 或日志中。

### 配置与数据目录

运行数据默认位于 `data/`，包括：

- `config.json`：本机配置，包含 DPAPI 加密后的敏感字段；
- `usage.jsonl`：本机用量记录；
- `balance-cache.json`：余额缓存；
- `token-guard.json`：Token Guard 状态。

这些文件都被 `.gitignore` 排除。仓库只保留 `data/config.example.json` 作为脱敏模板。

可通过环境变量把运行数据与源码分离：

```powershell
$env:TOKEN_USAGE_DATA_DIR = 'C:\TokenUsageProxyData'
$env:TOKEN_USAGE_PROJECT_ROOT = (Get-Location).Path
$env:TOKEN_USAGE_ARCHIVE_FILE = 'C:\TokenUsageProxyData\usage-archive.jsonl'
$env:TOKEN_USAGE_DASHBOARD = (Join-Path (Get-Location) 'dashboard.html')
node server.js
```

网关 Host 在代码中固定为 `127.0.0.1`。默认端口为 `8787`；如确有需要可通过 `PORT` 修改端口，但不要把监听地址改成 `0.0.0.0`。

### 构建 Windows App

要求：.NET 10 SDK、Windows、Node.js。App 会把 Node runtime、`server.js` 和 `dashboard.html` 嵌入单文件 EXE；运行时数据仍然外置，不会把当前机器的 Key 或日志打进程序。

```powershell
$node = (Get-Command node).Source
dotnet publish .\exe-host\TokenUsageCenter.csproj `
  -c Release -r win-x64 --self-contained true `
  -p:PublishSingleFile=true `
  -p:IncludeNativeLibrariesForSelfExtract=true `
  -p:NodeExePath="$node" `
  -o .\dist
```

`dist/`、`exe-host/bin/` 和 `exe-host/obj/` 已被忽略，不建议把 100MB 以上的 EXE 直接提交到 Git；正式版本应作为 GitHub Release asset 发布。

### 开发检查

```powershell
npm run check
node --check server.js
dotnet build .\exe-host\TokenUsageCenter.csproj -c Debug --no-restore
```

### 安全边界

- 不要提交 `data/config.json`，即使其中的 Key 是 DPAPI 密文；密文仍属于敏感配置；
- 不要提交 `usage.jsonl`、余额缓存、Token Guard 状态、历史保险库、日志或截图；
- 不要在前端、日志、Issue、PR 或诊断输出中暴露 API Key、Cookie、PAT、JWT 或 Prompt；
- 如果任何密钥曾经进入 Git 历史，应立即撤销/轮换，并在公开仓库前清理历史；
- 发布前请再次运行敏感信息扫描，并检查 `git diff --cached`。

## English

Token Usage Proxy is a localhost-only OpenAI-compatible gateway for multi-provider routing, usage accounting, balance monitoring, Token Guard protection, and an optional Windows tray monitor.

### Highlights

- Binds to `127.0.0.1` by design; default port is `8787`;
- Multi-provider and source-route configuration;
- OpenAI-style chat completions and SSE forwarding;
- Request, token, cache, latency, model, provider, and source analytics;
- Server-side balance adapters with provider-specific backoff;
- Per-source Token Guard circuit breaking;
- Supervisor/worker smooth reload with HTTP/SSE draining;
- Optional self-contained .NET WPF Windows monitor.

### Quick start

```powershell
npm run check
node server.js
```

Open <http://127.0.0.1:8787/>. Configure providers in the dashboard. Never commit API keys, cookies, PATs, JWTs, prompts, usage logs, or encrypted local configuration.

See the Chinese section above for data-directory overrides, Windows App publishing, and security guidance.

## License

This project is released under the [MIT License](LICENSE).
