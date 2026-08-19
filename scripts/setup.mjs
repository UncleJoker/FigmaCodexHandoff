// Guides the owner through non-secret configuration and stores credentials in macOS Keychain.
import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { stdin as input, stdout as output } from "node:process";
import { keychainService, readKeychainSecret } from "../service/config.mjs";
import { configDirectory, localConfigPath } from "../service/paths.mjs";
import { parseFigmaSource } from "../shared/figma-source.mjs";
import { isFileInsideSyncWindow, parseSyncCutoffDate } from "../service/sync-cutoff.mjs";

const terminal = readline.createInterface({ input, output });
const bufferedLines = [];
const pendingLineReaders = [];
let terminalClosed = false;

terminal.on("line", (line) => {
  const pending = pendingLineReaders.shift();
  if (pending) pending.resolve(line);
  else bufferedLines.push(line);
});

terminal.on("close", () => {
  terminalClosed = true;
  for (const pending of pendingLineReaders.splice(0)) pending.reject(new Error("终端输入已结束。"));
});

function promptLine(label) {
  output.write(label);
  if (bufferedLines.length) return Promise.resolve(bufferedLines.shift());
  if (terminalClosed) return Promise.reject(new Error("终端输入已结束。"));
  return new Promise((resolve, reject) => pendingLineReaders.push({ resolve, reject }));
}

async function promptFigmaSource() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const label = attempt === 0
      ? "Figma Team URL、Team ID 或 Design URL："
      : "请仅粘贴 Figma URL 或 Team ID：";
    const sourceInput = await promptLine(label);
    const source = parseFigmaSource(sourceInput);
    if (source) return { source, sourceInput };
    if (/implement this design/i.test(sourceInput)) {
      console.log("检测到 Figma 说明文字；终端会将多行粘贴拆开，正在继续读取下一行 URL。");
    } else {
      console.log("没有识别到有效的 Figma 链接，请重试。");
    }
  }
  throw new Error("连续三次未识别到 Figma Team 或 Design 文件链接。");
}

async function promptConfirmation(label) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await promptLine(label)).trim().toLocaleLowerCase();
    if (["y", "yes", "是"].includes(answer)) return true;
    if (["n", "no", "否", ""].includes(answer)) return false;
    console.log("请输入 y 或 n。");
  }
  throw new Error("未确认是否允许同步早于起始日期的 Design 文件。");
}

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

async function validateFigmaAccess(source, token) {
  const endpoint = source.mode === "team"
    ? `/teams/${encodeURIComponent(source.teamId)}/projects`
    : `/files/${encodeURIComponent(source.fileKeys[0])}/meta`;
  const response = await fetch(`https://api.figma.com/v1${endpoint}`, {
    headers: { "X-Figma-Token": token, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Figma 验证失败 (${response.status})：${(await response.text()).slice(0, 300)}`);
  return response.json();
}

try {
  console.log("\nFigma → Codex 内网交付站初始化\n");
  const { source, sourceInput } = await promptFigmaSource();

  const cutoffInput = await promptLine("同步文件修改起始日期 [2026-01-01]：");
  const syncCutoffDate = cutoffInput.trim() || "2026-01-01";
  parseSyncCutoffDate(syncCutoffDate);

  const publicBaseUrlInput = await promptLine("公司内网 HTTPS 地址 [本机：http://127.0.0.1:8788]：");
  const publicBaseUrl = (publicBaseUrlInput.trim() || "http://127.0.0.1:8788").replace(/\/$/, "");
  const isSecureUrl = /^https:\/\/[^\s]+$/i.test(publicBaseUrl);
  const isLocalUrl = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(publicBaseUrl);
  if (!isSecureUrl && !isLocalUrl) {
    throw new Error("正式内网地址必须使用 https://；仅 127.0.0.1 或 localhost 可以使用 http://。");
  }

  const defaultCidrs = isLocalUrl
    ? "127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
    : "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16";
  const cidrInput = await promptLine(`允许的公司网段，逗号分隔 [${defaultCidrs}]：`);
  const allowedCidrs = (cidrInput.trim() || defaultCidrs)
    .split(",").map((item) => item.trim()).filter(Boolean);
  terminal.pause();
  console.log("\n接下来由 macOS Keychain 读取一次 PAT。看到 password data for new item: 后粘贴并回车；输入不会显示。\n");
  storeSecretInteractively("figma-pat");
  const token = readKeychainSecret("figma-pat");
  if (!token) throw new Error("Figma PAT 不能为空。");

  const validationPayload = await validateFigmaAccess(source, token);
  const cutoffOverrideFileKeys = [];
  if (source.mode === "files") {
    const metadata = validationPayload.file ?? {};
    const file = {
      last_modified: metadata.last_touched_at ?? metadata.lastModified ?? metadata.version,
    };
    if (!isFileInsideSyncWindow(file, syncCutoffDate)) {
      terminal.resume();
      const shouldOverride = await promptConfirmation(
        `该 Design 文件早于 ${syncCutoffDate}，是否仍允许持续同步？[y/N]：`,
      );
      terminal.pause();
      if (!shouldOverride) throw new Error("该 Design 文件不在同步日期范围内，配置已取消。");
      cutoffOverrideFileKeys.push(source.fileKeys[0]);
    }
  }
  storeGeneratedSecret("bundle-hmac", crypto.randomBytes(48).toString("base64url"));

  const config = {
    sourceMode: source.mode,
    teamId: source.teamId,
    fileKeys: source.fileKeys,
    sourceUrl: source.sourceUrl ?? sourceInput.trim(),
    publicBaseUrl,
    trustedUserHeader: "x-auth-request-email",
    allowedCidrs,
    authMode: "cidr-only",
    syncCutoffDate,
    syncCutoffTimeZone: "Asia/Shanghai",
    cutoffOverrideFileKeys,
    profile: "kclios-uikit-snapkit",
    syncIntervalMinutes: 10,
    servicePort: 8788,
    webPort: 8787,
    mcpUrl: "http://127.0.0.1:3845/mcp",
    mcpDailyLimit: 150,
    mcpPerMinuteLimit: 10,
    allowLocalhostWithoutSso: true,
  };
  fs.mkdirSync(configDirectory, { recursive: true });
  fs.writeFileSync(localConfigPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  const sourceSummary = source.mode === "team"
    ? `发现 ${validationPayload.projects?.length ?? 0} 个 Project`
    : `已连接文件「${validationPayload.file?.name ?? source.fileKeys[0]}」`;
  console.log(`\n配置完成：${sourceSummary}。`);
  console.log("下一步：在 Figma Desktop 的 Dev Mode 中启用 Desktop MCP，然后运行 npm run dev:service。");
} catch (error) {
  console.error(`\n初始化失败：${error.message}`);
  process.exitCode = 1;
} finally {
  terminal.close();
}
