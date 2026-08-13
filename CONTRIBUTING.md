# Contributing

感谢参与 Token Usage Proxy。

## 开发原则

- 保持网关默认只监听 `127.0.0.1`；
- 不在前端、日志、测试输出或提交中暴露 API Key、Cookie、PAT、JWT、Prompt 或本机用量；
- 修改余额查询时遵守供应商 `Retry-After` 和退避策略；
- 修改 SSE/生命周期代码时验证在途请求、平滑重载和失败回滚；
- 运行测试前使用脱敏的临时数据目录，不要使用真实 `data/`。

## 提交前检查

```powershell
npm run check
node --check server.js
dotnet build .\exe-host\TokenUsageCenter.csproj -c Debug --no-restore
```

提交前检查：

1. `git status --short` 中没有 `data/config.json`、`data/usage.jsonl`、日志、缓存或 EXE；
2. `git diff --cached` 中没有任何密钥、Cookie、PAT、JWT 或加密配置；
3. 变更说明包含验证方式和已知限制。
