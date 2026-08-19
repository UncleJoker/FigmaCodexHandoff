# Contributing

感谢你为 Figma Codex Handoff 做贡献。

## 开发流程

1. Fork 并创建功能分支。
2. 使用非敏感的测试 Figma 文件和本地配置。
3. 安装依赖：

   ```bash
   npm ci
   ```

4. 开发前运行现有检查：

   ```bash
   npm run lint
   npm run build
   node --test tests/*.test.mjs
   ```

5. 保持改动聚焦，并补充与改动风险相称的测试或复现说明。
6. 提交 PR，说明问题、根因、实现方式、兼容性和验证结果。

## 代码约定

- 不在浏览器端暴露 Figma Token、HMAC 或 Keychain 内容。
- API 路径必须校验 CIDR、签名和资源作用域。
- 采集任务必须校验实际 File Key、Page ID 和 Node ID，避免数据写入错误目录。
- 增量判断不确定时必须完整采集，不能伪装为未变化。
- 同步失败不得覆盖上一个成功快照。
- 大型 JSON 和二进制资源存文件系统，SQLite 保存索引和状态。
- 新增持久化字段时提供幂等迁移与旧数据兼容策略。

## 文档与示例数据

- 示例必须使用虚构域名、私有地址示例和占位 File Key。
- 不要提交真实 Figma 链接、内部项目名、人员信息或公司证书。
- 不要提交从 Figma 导出的版权素材作为测试夹具，除非你拥有再分发权。

## Issue 建议格式

- 环境：macOS、Node、Figma Desktop 版本
- 任务范围：File / Page / Group / Screen
- 可见现象
- 相关日志（脱敏）
- 可复现步骤
- 预期行为

安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。
