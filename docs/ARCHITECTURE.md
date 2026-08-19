# Architecture

## 目标

Figma Codex Handoff 将 Figma 设计数据转换为可查询、可缓存和可交付给代码 Agent 的本地数据集。REST、Desktop MCP 和 Figma 插件都被视为可失败的外部边界；SQLite 与文件系统中的最近成功快照是站点读取真源。

## 进程

### Web

- Vinext/React 前端。
- 展示 Project、文件、Page、设计组和 Screen。
- 提供整页、整套流程和元素选择器。
- 不读取 Keychain，也不接触 Figma PAT。

### Service

- Node.js API，默认监听 `127.0.0.1:8788`。
- 管理发现、同步、采集队列、数据库、资源和 Bundle。
- 负责 CIDR、HMAC、任务身份和 Screen Hash 校验。

### Figma plugin Worker

- 运行在 Figma Desktop 开发插件环境。
- 读取当前文件/Page 的节点树和可渲染内容。
- 通过 localhost API 获取任务、上传分块 JSON、截图和素材。
- Worker 回传的实际 File/Page/Node 必须与任务一致。

### Desktop automation

- macOS Swift/AppleScript 边界。
- 打开任务 URL、恢复文件、关闭白名单弹窗并启动开发插件。
- 不应在 Worker 正在写入时重启 Figma。

## 存储

```text
storage/
├── handoff.sqlite
├── previews/
├── contexts/
├── ai-contexts/
├── assets/
├── bundles/
└── snapshots/
```

- SQLite 保存文件、Page、Screen、设计组、队列、资源引用和同步记录。
- JSON、截图、ZIP 和原始资源保存在文件系统。
- 文件路径以项目相对路径持久化，便于迁移到其他用户名或目录。
- 资源使用 SHA-256 去重。

## 同步生命周期

1. 发现 Team Project 和显式 File Key。
2. 比较文件 metadata。
3. 变化文件更新 Page 清单。
4. 为目标 Page/Group/Screen 创建采集任务。
5. Worker 读取节点并请求服务端 probe。
6. 未变化节点写入本轮 seen 集；变化节点导出完整内容。
7. 所有目标校验后提交指纹、快照和目录版本。
8. 只有成功完成的整轮任务才归档未出现节点。

## 失败原则

- 外部请求失败时保留上一成功版本。
- Worker 失联时保留断点和成功节点。
- 任务身份不一致时拒绝写入。
- 截图、Context 或素材缺失时不提交变化节点。
- 登录、权限、MFA 或服务故障不能被错误标记为成功。
- 同一 Figma Desktop 实例默认由单 Worker 串行驱动。

## Bundle 安全

- Bundle 生成后不可变。
- 下载 URL 限定到单个 Bundle ID。
- `expires` 与 HMAC 必须同时通过。
- 正常页面/API 和 Bundle 下载都受部署访问策略约束。
- Bundle 提示要求代码 Agent 下载到系统临时目录，使用后移除 ZIP 与解压内容。

## 扩展点

- 其他凭据后端：实现与 Keychain 等价的 Secret Store。
- 其他反向代理：保留来源 IP、HTTPS 和签名参数。
- 其他代码 Agent：消费版本化 Screen/Group/Selection Context Schema。
- 其他分组算法：保持稳定 Group ID 与人工覆盖优先级。
