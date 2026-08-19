// Validates and stores only the local Figma credential after non-secret configuration already exists.
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { keychainService, loadConfig, readKeychainSecret } from "../service/config.mjs";

function storeSecretInteractively(account) {
  const result = spawnSync(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-s", keychainService, "-a", account, "-w"],
    { stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error("写入 Figma PAT 到 Keychain 失败。");
}

function storeGeneratedSecret(account, secret) {
  const result = spawnSync(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-s", keychainService, "-a", account, "-w", secret],
    { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`写入 Bundle 密钥失败：${result.stderr.trim()}`);
}

async function validateToken(config, token) {
  const endpoint = config.teamId
    ? `/teams/${encodeURIComponent(config.teamId)}/projects`
    : `/files/${encodeURIComponent(config.fileKeys[0])}/meta`;
  const response = await fetch(`https://api.figma.com/v1${endpoint}`, {
    headers: { "X-Figma-Token": token, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const hint = response.status === 403
      ? "请确认 PAT 包含 file_metadata:read，并且账号可以访问该文件。"
      : (await response.text()).slice(0, 300);
    throw new Error(`Figma 验证失败 (${response.status})：${hint}`);
  }
  return response.json();
}

try {
  const config = loadConfig();
  console.log("\n即将由 macOS Keychain 安全读取一次 Figma PAT。\n");
  console.log("看到 password data for new item: 后直接粘贴 PAT 并回车；输入不会显示。\n");
  storeSecretInteractively("figma-pat");
  const token = readKeychainSecret("figma-pat");
  if (!token) throw new Error("Figma PAT 不能为空。");
  const payload = await validateToken(config, token);
  storeGeneratedSecret("bundle-hmac", crypto.randomBytes(48).toString("base64url"));
  console.log(`凭据配置完成：${payload.file?.name ?? "Figma 访问已验证"}。`);
  console.log("下一步运行：npm run sync:once");
} catch (error) {
  console.error(`\n凭据配置失败：${error.message}`);
  process.exitCode = 1;
}
