// Loads non-secret runtime settings and reads secrets only from macOS Keychain.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { localConfigPath } from "./paths.mjs";

const keychainService = "com.kclios.figma-codex-handoff";

const defaultConfig = {
  captureMode: "figma-plugin",
  publicBaseUrl: "http://localhost:8788",
  fileKeys: [],
  trustedUserHeader: "x-auth-request-email",
  authMode: "cidr-only",
  allowedCidrs: ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
  profile: "kclios-uikit-snapkit",
  syncIntervalMinutes: 10,
  servicePort: 8788,
  webPort: 8787,
  mcpUrl: "http://127.0.0.1:3845/mcp",
  mcpDailyLimit: 150,
  mcpPerMinuteLimit: 10,
  allowLocalhostWithoutSso: true,
  syncCutoffDate: "2026-01-01",
  syncCutoffTimeZone: "Asia/Shanghai",
  cutoffOverrideFileKeys: [],
  captureAutomationPausedFileKeys: [],
};

export function loadConfig({ required = true } = {}) {
  if (!fs.existsSync(localConfigPath)) {
    if (required) {
      throw new Error("尚未配置。请先运行 npm run setup。");
    }
    return { ...defaultConfig };
  }

  const parsed = JSON.parse(fs.readFileSync(localConfigPath, "utf8"));
  const config = { ...defaultConfig, ...parsed };
  const hasTeam = /^\d+$/.test(String(config.teamId ?? ""));
  const hasFiles = Array.isArray(config.fileKeys) && config.fileKeys.some((key) => /^[A-Za-z0-9]+$/.test(key));
  if (required && !hasTeam && !hasFiles) {
    throw new Error("config/local.json 缺少有效的 Figma Team ID 或文件 Key。");
  }
  return config;
}

export function readKeychainSecret(account) {
  try {
    return execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", keychainService, "-a", account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return "";
  }
}

export function requireFigmaToken() {
  const token = readKeychainSecret("figma-pat");
  if (!token) throw new Error("Keychain 中没有 Figma PAT，请运行 npm run setup。");
  return token;
}

export function requireBundleSecret() {
  const secret = readKeychainSecret("bundle-hmac");
  if (!secret) throw new Error("Keychain 中没有 Bundle 签名密钥，请运行 npm run setup。");
  return secret;
}

export { keychainService };
