// Installs user LaunchAgents without embedding Figma credentials in plist files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../service/config.mjs";

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const launchAgentsDirectory = path.join(os.homedir(), "Library", "LaunchAgents");
const logsDirectory = path.join(projectDirectory, "logs");
const caddyPath = path.join(projectDirectory, "runtime", "caddy-v2.11.4-darwin-arm64", "caddy");
const caddyConfigPath = path.join(projectDirectory, "deploy", "Caddyfile.local");
const backgroundWorkingDirectory = path.join(os.homedir(), "Library", "Application Support", "FigmaCodexHandoff");
const npmCliPath = process.env.npm_execpath;
const launchAgentPath = [path.dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const config = loadConfig();
if (!npmCliPath) throw new Error("请通过 npm run launchd:install 执行安装。");

const automationSourcePath = path.join(projectDirectory, "scripts", "FigmaCaptureAutomation.swift");
const automationInfoPath = path.join(projectDirectory, "deploy", "FigmaCaptureAutomation-Info.plist");
const automationAppPath = path.join(projectDirectory, "deploy", "FigmaCodexCaptureAgent.app");
if (fs.existsSync(automationSourcePath) && fs.existsSync(automationInfoPath)) {
  fs.rmSync(automationAppPath, { recursive: true, force: true });
  const automationExecutableDirectory = path.join(automationAppPath, "Contents", "MacOS");
  const automationExecutablePath = path.join(automationExecutableDirectory, "applet");
  fs.mkdirSync(automationExecutableDirectory, { recursive: true });
  fs.copyFileSync(automationInfoPath, path.join(automationAppPath, "Contents", "Info.plist"));
  const compileResult = spawnSync("/usr/bin/xcrun", [
    "swiftc", "-O", automationSourcePath, "-o", automationExecutablePath,
    "-framework", "AppKit", "-framework", "Security",
  ], { encoding: "utf8" });
  if (compileResult.status !== 0) throw new Error(`编译 Figma 自动化 App 失败：${compileResult.stderr.trim()}`);
  const stableRequirement = '=designated => identifier "com.kclios.figma-codex-handoff.capture-agent"';
  const signResult = spawnSync("/usr/bin/codesign", [
    "--force", "--sign", "-", "--requirements", stableRequirement, automationAppPath,
  ], { encoding: "utf8" });
  if (signResult.status !== 0) throw new Error(`签名 Figma 自动化 App 失败：${signResult.stderr.trim()}`);
}

fs.mkdirSync(launchAgentsDirectory, { recursive: true });
fs.mkdirSync(logsDirectory, { recursive: true, mode: 0o700 });
fs.mkdirSync(backgroundWorkingDirectory, { recursive: true, mode: 0o700 });

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function plist(label, args, stdoutName, workingDirectory = projectDirectory) {
  const argumentXml = args.map((argument) => `      <string>${xmlEscape(argument)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
${argumentXml}
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(workingDirectory)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${xmlEscape(launchAgentPath)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xmlEscape(path.join(logsDirectory, stdoutName))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(path.join(logsDirectory, stdoutName.replace(".log", ".error.log")))}</string>
</dict></plist>\n`;
}

const agents = [
  {
    label: "com.kclios.figma-codex-handoff.web",
    args: [process.execPath, npmCliPath, "run", "start", "--", "--hostname", "127.0.0.1", "--port", String(config.webPort ?? 8787)],
    log: "web.log",
  },
  {
    label: "com.kclios.figma-codex-handoff.service",
    args: [process.execPath, path.join(projectDirectory, "service", "index.mjs")],
    log: "service.log",
    workingDirectory: backgroundWorkingDirectory,
  },
  {
    label: "com.kclios.figma-codex-handoff.figma-agent",
    // Prefer the system Node for launchd automation. Some macOS versions can
    // stall a relocated bundled runtime in dyld when it starts as a new agent.
    args: [fs.existsSync("/opt/homebrew/bin/node") ? "/opt/homebrew/bin/node" : process.execPath,
      path.join(projectDirectory, "scripts", "figma-plugin-agent.mjs")],
    log: "figma-agent.log",
    workingDirectory: backgroundWorkingDirectory,
  },
];

if (fs.existsSync(caddyPath) && fs.existsSync(caddyConfigPath)) {
  agents.push({
    label: "com.kclios.figma-codex-handoff.caddy",
    args: [caddyPath, "run", "--config", caddyConfigPath, "--adapter", "caddyfile"],
    log: "caddy.log",
  });
} else {
  console.log("未发现离线 Caddy 或 Caddyfile.local，本机开发模式只安装 Web 与 Service。");
}

for (const agent of agents) {
  const destination = path.join(launchAgentsDirectory, `${agent.label}.plist`);
  spawnSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}`, destination], { stdio: "ignore" });
  fs.writeFileSync(destination, plist(agent.label, agent.args, agent.log, agent.workingDirectory), { mode: 0o600 });
  const result = spawnSync("/bin/launchctl", ["bootstrap", `gui/${process.getuid()}`, destination], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`加载 ${agent.label} 失败：${result.stderr.trim()}`);
console.log(`已安装 ${agent.label}`);
}

if (fs.existsSync(automationAppPath)) {
  console.log(`Figma 自动化 App：${automationAppPath}`);
}
