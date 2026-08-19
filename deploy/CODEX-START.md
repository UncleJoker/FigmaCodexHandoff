# Codex 接管说明

你正在一台新的 Apple Silicon Mac 上部署 Figma → Codex 内网交付站。

1. 完整阅读 `docs/局域网部署与迁移指南.md`。
2. 使用 `./runtime/node-v24.18.1-darwin-arm64/bin/node verify-package.mjs` 校验清单中的 SHA-256，不要跳过失败项。
3. 执行 `install-offline.command`；安装过程不得访问互联网。
4. 在目标项目运行 `npm run setup`，让用户亲自把新的只读 Figma PAT 输入 macOS Keychain。不得要求用户把 PAT 发到对话中，也不得将 PAT 写入文件或日志。
5. 内网地址使用部署 Mac 的固定 IP 和 `8443` 端口，例如 `https://192.168.1.20:8443`；访问模式使用 CIDR 白名单，不配置账号、密码或 SSO。
6. 运行 `npm run build && npm run lan:configure && npm run launchd:install`。
7. 启动后验证健康接口、Page 导航、截图、复制 JSON、复制给 Codex和 ZIP 下载。
8. 指导管理员将 Caddy 内网根证书安装到需要访问站点的 Mac；这只建立 HTTPS 信任，不会产生网站登录。

若 Figma Desktop MCP 未启用，REST 数据和站点必须继续可用；只把 MCP 状态标记为降级。
