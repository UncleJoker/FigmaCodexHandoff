# Figma Codex Handoff

> 将 Figma 文件、页面、设计流程、组件和素材同步到可在局域网访问的设计交付站，并生成可直接交给 Codex 或其他代码 Agent 的结构化实现包。

[![CI](https://github.com/UncleJoker/FigmaCodexHandoff/actions/workflows/ci.yml/badge.svg)](https://github.com/UncleJoker/FigmaCodexHandoff/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933)](package.json)

Figma Codex Handoff 是一个面向设计研发协作的本地优先工具。采集 Mac 登录 Figma Desktop 后，可通过 Figma REST API、Desktop MCP 和本地开发插件获得设计数据；团队成员只需要访问内网站点，就能浏览 UI、查看完整元素树、选择页面内模块、下载整套流程截图，并复制带 ZIP 下载命令的 Codex 实现提示。

项目不会共享 Figma Cookie，也不会把 Token、密码或设计缓存提交到 Git。凭据保存在采集 Mac 的 macOS Keychain，设计截图、SQLite、资源和 Bundle 默认只保存在本机 `storage/`。

> [!IMPORTANT]
> 本项目是实验性开源工具，不是 Figma 或 OpenAI 官方产品。请确认你的 Figma 席位、文件权限、公司数据政策和第三方服务条款允许使用自动化采集。

## 主要能力

- **多层目录**：按 `Project → Figma 文件 → Page → 设计组` 浏览。
- **流程分组**：优先使用 Section 和 Prototype 关系，并结合画布坐标自动识别流程、Variant 行、组件集和图标套件。
- **保守增量采集**：比较节点指纹；确认未变化且本地缓存完整时跳过截图和素材导出，判断不确定时回退为完整采集。
- **页面内组件点选**：在截图和元素树中选择 Frame、Group、Component、Instance 或多个节点，生成局部模块交付包。
- **Codex Bundle**：支持单屏、模块和整套流程 ZIP，包含截图、元素树、变量、标注、组件、素材和实现提示。
- **局域网交付**：应用只监听 `127.0.0.1`，通过 Caddy 或 Nginx 提供 HTTPS、CIDR 白名单和短期签名下载链接。
- **本地凭据**：Figma PAT、自动登录凭据和 Bundle HMAC 只写入 macOS Keychain。
- **断点与队列**：采集任务记录已处理节点、失败原因和恢复状态，Worker 中断后可以续跑。
- **离线迁移**：可生成包含 Node、Caddy、npm 缓存和可选设计缓存的 Apple Silicon Mac 离线包。

## 界面预览

![Figma Codex Handoff dashboard](public/figma-codex-handoff-og.png)

## 工作原理

```mermaid
flowchart LR
    F[Figma Desktop] --> P[本地 Figma 插件 Worker]
    R[Figma REST API] --> S[Node.js 同步服务]
    M[Desktop MCP] --> S
    P --> S
    S --> D[(SQLite)]
    S --> A[截图 / JSON / 素材 / ZIP]
    D --> W[Vinext Web]
    A --> W
    W --> C[Caddy / Nginx HTTPS]
    C --> U[局域网开发者]
    U --> X[Codex / 代码 Agent]
```

各数据源的职责：

| 数据源 | 用途 | 不可用时 |
| --- | --- | --- |
| Figma REST API | Team/Project/文件发现、文件 metadata、结构和图片资源 | 可以只使用直接链接与本地插件，但自动发现能力会受限 |
| Figma Desktop 插件 | 读取当前文件/Page 的完整节点、渲染截图、矢量和图片引用 | 任务保留在队列中并等待 Worker 恢复 |
| Desktop MCP | 生成面向代码 Agent 的 `get_design_context` | 使用标准化元素树生成降级上下文 |

更多内部结构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 系统要求

### 开发环境

- Node.js `>= 22.13.0`
- npm
- macOS（Keychain、LaunchAgent 和自动化功能依赖 macOS）
- Figma Desktop
- 能读取目标文件并运行开发插件的 Figma 席位

Web、API 和大部分测试可以在其他系统运行，但以下功能目前是 macOS 专用：

- Keychain 凭据管理
- Figma Desktop UI 自动恢复
- LaunchAgent 常驻服务
- Apple Silicon 离线部署包

### Figma 权限

- 使用 REST 同步时，需要只读 Personal Access Token。
- 使用本地插件时，需要对目标文件具备运行插件的权限。
- 使用 Desktop MCP 时，需要在 Figma Desktop 的 Dev Mode 中启用 MCP。
- View-only、MFA、验证码、SSO 阻塞或文件权限丢失无法由项目绕过。

## 快速开始

### 1. 克隆与安装

```bash
git clone https://github.com/UncleJoker/FigmaCodexHandoff.git
cd FigmaCodexHandoff
npm ci
```

### 2. 初始化配置

```bash
npm run setup
```

向导会要求输入：

- Figma Team URL、Team ID 或 Design URL
- 文件修改起始日期
- 本机或内网 HTTPS 地址
- 允许访问的 CIDR
- Figma 只读 PAT

非敏感配置写入 `config/local.json`，该文件已被 Git 忽略。PAT 和自动生成的 Bundle HMAC 写入 macOS Keychain，不会保存到配置文件。

如果已存在配置，只需重新录入 PAT：

```bash
npm run setup:credentials
```

### 3. 安装本地 Figma 插件

1. 打开 Figma Desktop。
2. 进入 **Plugins → Development → Import plugin from manifest**。
3. 选择仓库中的 `figma-plugin/manifest.json`。
4. 打开一个有权限的 Design 文件。
5. 运行开发插件 **Figma Codex 本机采集**。

插件只连接 `localhost` 服务，不应将 Worker 端点暴露到公网。

### 4. 启动开发服务

打开两个终端：

```bash
npm run dev:service
```

```bash
npm run dev
```

默认地址：

- Web：终端输出的 Vinext Local URL
- API：`http://127.0.0.1:8788`
- Figma Desktop MCP：`http://127.0.0.1:3845/mcp`

### 5. 首次同步

```bash
npm run sync:once
```

首次同步需要建立文件、Page、Screen 和资源缓存，耗时取决于 Figma 文件规模。后续同步会根据 metadata 和节点指纹尽量跳过未变化内容。

## 生产运行

```bash
npm run build
npm run launchd:install
```

默认情况下，Web 与 API 只监听回环地址。不要直接把 Node.js 端口暴露到局域网或公网。

卸载 LaunchAgents：

```bash
npm run launchd:uninstall
```

## 局域网部署

项目支持两种入口：

1. **Caddy + CIDR**：适合可信办公网，无个人账号体系。
2. **公司反向代理 + SSO**：适合需要身份控制和审计的环境。

生成 Caddy 配置：

```bash
npm run lan:configure
```

详细部署、证书信任、固定 IP、备份和迁移步骤见：

- [局域网部署与迁移指南](docs/局域网部署与迁移指南.md)
- [deploy/Caddyfile.template](deploy/Caddyfile.template)
- [deploy/nginx.example.conf](deploy/nginx.example.conf)

> [!WARNING]
> CIDR 模式会把允许网段内的设备视为可信用户。不要把站点端口映射到公网，也不要在不可信 Wi-Fi 上使用宽泛网段。

## 增量采集

增量采集以 UI 节点为粒度：

1. Worker 读取目标节点的元素树。
2. 服务端计算版本化 `CaptureFingerprint`。
3. 与上一次成功指纹比较。
4. 指纹一致且截图、Context、素材完整时，标记为未变化并跳过导出。
5. 新节点、指纹变化、依赖变化、缓存缺失或判断失败时执行完整采集。
6. 任务完整校验成功后才归档真正删除的节点。

这个策略偏保守：宁可多采一次，也不把无法确定的节点错误当作未变化。

## 设计分组

站点将 Figma 画布整理为：

- `flow`：连续 UI 流程
- `asset-set`：图标、导航状态或资源套件
- `component-set`：组件与 Variant 集合
- `collection`：无法明确归类的画布集合

分组优先级：

1. 最近的 Figma Section
2. Prototype 连线
3. 画布坐标、尺寸、行列和间距
4. 名称与明暗背景匹配
5. 人工合并、拆分、重命名和排序覆盖

自动分组只修改本地数据库，不会修改 Figma 云端文件。

## Codex 交付包

### 单屏 Bundle

```text
implementation-prompt.md
screen.png
context.json
elements.json
variables.json
annotations.json
components.json
mcp-design-context.md
assets/
```

### 页面内模块 Bundle

```text
implementation-prompt.md
selection.json
module@2x.png
module@3x.png
page.png
page-highlighted.png
elements.json
parent-context.json
variables.json
annotations.json
components.json
element-assets.json
asset-manifest.json
mcp-element-context.md
assets/
```

### 整套流程 Bundle

```text
flow-implementation-prompt.md
group.json
contact-sheet.png
screens/
assets/
```

下载链接带 HMAC 签名，只允许读取一个不可变 ZIP，并在默认 30 分钟后过期。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run setup` | 初始化来源、日期、内网和 Keychain 凭据 |
| `npm run setup:credentials` | 仅更新 Figma PAT |
| `npm run setup:figma-login` | 在本机 Keychain 配置自动登录凭据 |
| `npm run dev` | 启动 Web 开发服务 |
| `npm run dev:service` | 启动 API 开发服务 |
| `npm run sync:once` | 执行一次同步 |
| `npm run config:cutoff -- YYYY-MM-DD` | 修改文件级同步起始日期 |
| `npm run build` | 生产构建 |
| `npm run start` | 启动生产 Web |
| `npm run launchd:install` | 安装/刷新 LaunchAgents |
| `npm run launchd:uninstall` | 卸载 LaunchAgents |
| `npm run package:lan:code` | 生成不带设计缓存的离线包 |
| `npm run package:lan -- --with-storage` | 同步空闲时生成带缓存的离线包 |
| `npm run lint` | ESLint 检查 |
| `npm test` | 构建并运行 Node 测试 |

## 项目结构

```text
app/           Web UI
service/       Node.js API、同步、队列、Bundle 和持久化边界
figma-plugin/  本地 Figma 开发插件
scripts/       初始化、自动化、部署和打包脚本
shared/        版本化 JSON Schema 和共享解析逻辑
db/            Drizzle 数据库入口与 Schema
drizzle/       数据库迁移元数据
worker/        Sites/Worker 入口
deploy/        Caddy、Nginx、LaunchAgent 和离线安装模板
docs/          架构与部署文档
tests/         Node 测试
storage/       本地数据库、截图、资源和 ZIP（不提交）
```

## 安全边界

不会提交或打包进开源源码的内容：

- Figma PAT、账号密码、Cookie 和 GitHub Token
- `config/local.json`
- `storage/`、SQLite、WAL/SHM、设计截图和素材
- `logs/`
- Caddy 根证书、私钥和本机配置
- `runtime/`、`offline/`、`releases/` 和离线数据包

发布前建议运行：

```bash
git status --short
git grep -nE 'figd_|BEGIN .*PRIVATE KEY|gh[pousr]_|password[[:space:]]*[:=]'
```

安全问题请不要公开提交 Issue，参见 [SECURITY.md](SECURITY.md)。

## 故障排查

### 页面一直显示“正在加载设计数据”

- 检查 `http://127.0.0.1:8788/api/health`。
- 查看 `logs/service.log` 与 `logs/web.error.log`。
- 大型目录接口可能需要传输数 MB 压缩数据；不要同时频繁刷新多个页面。

### Worker 在线但进度不动

- 确认 Figma Desktop 当前打开的是任务要求的 File/Page。
- 确认开发插件仍在运行并持续发送心跳。
- 检查是否有登录、网络、权限、Dev Mode 或弹窗阻塞。
- 不要同时启动多个 Worker 操作同一个 Figma Desktop 实例。

### 新 Page 没有出现

- 文件级同步和 Page/Screen 采集是不同阶段。
- 确认任务范围是整个文件或目标 Page，而不是旧设计组快照。
- 检查 Worker 回传的实际 File Key、Page ID 和目标任务是否一致。
- 目录只在成功提交后刷新，失败任务不会覆盖上一个成功快照。

### MCP 不可用

MCP 是增强层。站点仍可以使用标准化元素树和 REST/插件数据生成降级上下文。需要 MCP 时，在 Figma Desktop Dev Mode 中启用本地 MCP，并确认 `127.0.0.1:3845` 可访问。

## 已知限制

- Figma REST API 不提供账号 Drafts/Recents 的完整枚举，需要 Team Project 或显式 File Key。
- Page/Frame 没有可靠的修改时间，日期过滤只能作用于文件 metadata。
- Figma Desktop UI 自动化会受 Figma 更新、系统权限、弹窗和网络状态影响。
- 单台 Mac 默认应使用单 Worker 串行采集；多个 Worker 同时驱动一个 Figma Desktop 实例可能互相抢占文件和插件状态。
- 大文件首次采集仍然耗时，增量策略只对已存在的成功基线生效。
- 自动登录不能绕过 MFA、验证码、SSO 或文件权限。

## 参与贡献

欢迎提交 Bug、文档改进和功能 PR。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

建议优先贡献：

- 更稳定的 Figma 插件协议与任务身份校验
- 更小的目录 API 和分页/按需加载
- 跨平台凭据适配
- 分组算法与大型文件性能优化
- 可复现的测试夹具和安全扫描

## License

本项目采用 [MIT License](LICENSE)。

Figma、Codex、OpenAI 及其他商标归各自权利人所有。本项目与这些公司不存在官方隶属或背书关系。
