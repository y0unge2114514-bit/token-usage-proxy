# Security Policy

## Reporting a vulnerability

请不要在公开 Issue、PR 或讨论中粘贴 API Key、Cookie、PAT、JWT、Prompt、完整请求体或本机日志。

如果你发现安全问题，请优先使用 GitHub 的 Private Vulnerability Reporting；如果仓库尚未启用，请通过维护者 GitHub 账号的私信或其他私下渠道联系，并提供最小复现信息。

## Sensitive data rules

- `data/config.json` 即使只包含 DPAPI 密文，也属于敏感本机配置；
- `data/usage.jsonl`、余额缓存、Token Guard 状态、历史保险库和日志不得公开；
- 发现密钥进入 Git 历史时，应立即撤销/轮换，再清理历史并强制推送修复后的历史；
- 网关不应改为监听 `0.0.0.0`，除非未来明确设计并重新审查认证、TLS 和访问控制（多设备同步采用**独立 8788 端口**实现：仅提供 `/api/sync/*` 统计上报/下发，令牌鉴权；8787 代理与控制面保持仅本机）；
- 同步令牌仅限可信局域网内使用；同步传输为明文 HTTP，禁止跨 VLAN / 公网；设备令牌在中央只存 SHA-256 哈希。
