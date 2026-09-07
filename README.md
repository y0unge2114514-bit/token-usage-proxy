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

## 5. 多设备局域网同步（离线合并、互为备份）

网关默认只监听本机；如需把局域网内多台设备的用量汇总到一台“中央网关”，使用内置同步机制（默认关闭）：

```text
笔电（离线使用）──上报→ 中央网关(本机) ──下发→ 笔电（互为备份）
   127.0.0.1:8787        8788 同步端口        sync-archive.jsonl
```

### 开启步骤（中央）
1. 打开仪表盘 → 设备管理 / 同步设置（或 App 托盘“同步配置”，或访问 `http://127.0.0.1:8787/#sync`）；
2. 勾选“开启同步接收（本机作为中央）”→ 保存（默认监听 `0.0.0.0:8788`，仅统计记录；不提供代理/控制接口）；
3. “新增设备” → 生成设备编号与一次性令牌；把令牌复制到对应设备的配置。

### 开启步骤（设备侧）
1. 设备上的网关打开 设备管理 / 同步设置；
2. 填写：上报目标地址（如 `http://192.168.1.2:8788`）、本机令牌（中央生成）、本机设备名、上报间隔；
3. 保存即自动双向同步：本地记录先写本机 `usage.jsonl`，后台批量上报；中央新记录也会拉取保存到本机 `sync-archive.jsonl`。断线时记录转入本地队列（`sync-outbox.jsonl`），网络恢复后自动补传，不影响本机使用。

### 数据与安全
- 同步内容：仅统计元数据（时间、线路、模型、来源、时长、状态、Token/缓存）＋设备标识；**不含** API Key、Prompt、会话；
- 设备身份：令牌中央哈希存储，请求体中的设备编号不可伪造（以令牌反查为准）；
- 去重：每条记录带全局唯一 `recordId`，重复上报自动去重（离线重传/并发安全）；
- 控制面隔离：8788 端口只提供 `/api/sync/*`；`/proxy/*`、`/route/*`、`/api/control/*`、`/api/providers` 等一律 404——局域网设备**不能**通过同步端口发起代理请求；
- 常已知限制：传输为明文 HTTP，仅限可信局域网；请勿跨 VLAN / 公网使用。

### macOS 兼容说明
- 网关核心（server.js）可在 macOS 运行：密钥存储按平台自动适配（Windows=DPAPI；macOS=Keychain；其他平台=本机文件 0600，会明确警告）；
- Windows 通知、WPF App（EXE）为 Windows 专属；macOS 使用 `node server.js` + 浏览器仪表盘；
- 鸿蒙/Android 可作为仪表盘查看端（浏览器打开），其自身统计上报暂不在一期范围。

## License

This project is released under the [MIT License](LICENSE).
