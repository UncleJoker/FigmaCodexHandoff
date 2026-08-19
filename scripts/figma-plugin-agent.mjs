// Opens the queued Figma Desktop file and launches the local capture plugin without operator input.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const apiBaseUrl = process.env.FIGMA_CAPTURE_API ?? "http://127.0.0.1:8788";
const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const automationAppPath = path.join(projectDirectory, "deploy", "FigmaCodexCaptureAgent.app");
const registeredPluginDirectory = process.env.FIGMA_REGISTERED_PLUGIN_DIR
  ?? path.join(process.env.HOME ?? "", "Documents", "FigmaCodexPlugin");
const registeredPluginManifestPath = path.join(registeredPluginDirectory, "manifest.json");
const automationStatusPath = path.join(projectDirectory, "storage", "runtime", "figma-agent-launch.json");
const automationAgentLockPath = path.join(projectDirectory, "storage", "runtime", "figma-agent.lock");
const pollIntervalMs = 2_000;
const sameFileRetryMs = 30_000;
const failedFileCooldownMs = 5 * 60_000;
const figmaReadyTimeoutMs = 90_000;
const figmaReadyPollMs = 2_500;
const workerReadyTimeoutMs = 90_000;
// A distinct development-plugin identity prevents Figma from launching an old
// registration when several historical manifests share the former name.
const pluginName = "Figma Codex 自动采集 v2";
let lastOpenedFileKey = "";
let lastOpenTime = 0;
let isLaunchingPlugin = false;
let automationAgentLockDescriptor = null;
const cooldownUntilByFileKey = new Map();

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Prevents two launchers from competing for the same Figma window and plugin
// menu. A crashed process leaves a stale PID that the next launcher replaces.
function acquireAutomationAgentLock() {
  fs.mkdirSync(path.dirname(automationAgentLockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      automationAgentLockDescriptor = fs.openSync(automationAgentLockPath, "wx", 0o600);
      fs.writeFileSync(automationAgentLockDescriptor, String(process.pid));
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const existingProcessId = Number(fs.readFileSync(automationAgentLockPath, "utf8").trim());
      try {
        if (Number.isInteger(existingProcessId) && existingProcessId > 0) {
          process.kill(existingProcessId, 0);
          console.log(`Figma 自动采集代理已运行（PID ${existingProcessId}），当前进程退出。`);
          process.exit(0);
        }
      } catch (processError) {
        if (processError.code === "EPERM") {
          console.log(`Figma 自动采集代理 PID ${existingProcessId} 不可访问，当前进程退出。`);
          process.exit(0);
        }
      }
      fs.rmSync(automationAgentLockPath, { force: true });
    }
  }
  throw new Error("无法取得 Figma 自动采集代理单实例锁。");
}

// Removes only the lock owned by this process so a replacement agent can start
// immediately after launchd restarts it.
function releaseAutomationAgentLock() {
  if (automationAgentLockDescriptor === null) return;
  try {
    fs.closeSync(automationAgentLockDescriptor);
    const lockOwner = Number(fs.readFileSync(automationAgentLockPath, "utf8").trim());
    if (lockOwner === process.pid) fs.rmSync(automationAgentLockPath, { force: true });
  } catch {
    // A missing lock is already released.
  }
  automationAgentLockDescriptor = null;
}

function refreshRegisteredPluginFiles() {
  fs.mkdirSync(registeredPluginDirectory, { recursive: true, mode: 0o700 });
  for (const fileName of ["manifest.json", "code.js", "ui.html"]) {
    const sourcePath = path.join(projectDirectory, "figma-plugin", fileName);
    const destinationPath = path.join(registeredPluginDirectory, fileName);
    const temporaryPath = `${destinationPath}.tmp-${process.pid}`;
    fs.copyFileSync(sourcePath, temporaryPath);
    fs.renameSync(temporaryPath, destinationPath);
  }
}

function runCommand(command, args, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let errorText = "";
    let finished = false;
    const timeout = setTimeout(() => {
      if (finished) return;
      child.kill("SIGTERM");
      reject(new Error(`${command} 超过 ${Math.round(timeoutMs / 1000)} 秒未返回`));
    }, timeoutMs);
    child.stderr.on("data", (chunk) => { errorText += chunk; });
    child.once("error", (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (status) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (status === 0) resolve();
      else reject(new Error(errorText.trim() || `${command} 返回 ${status}`));
    });
  });
}

async function runAutomation(pluginArgument, target) {
  fs.mkdirSync(path.dirname(automationStatusPath), { recursive: true, mode: 0o700 });
  fs.rmSync(automationStatusPath, { force: true });
  const diagnosticTimeoutMs = ["__diagnose__", "__recover__", "__refresh_view__"].includes(pluginArgument)
    ? 15_000 : 55_000;
  try {
    await runCommand("/usr/bin/open", ["-n", "-W", automationAppPath, "--args", pluginArgument,
      automationStatusPath, target.fileName, registeredPluginManifestPath], diagnosticTimeoutMs);
  } catch (error) {
    // `open -W` is only a wrapper. If AppleScript wedges inside the signed app,
    // terminating the wrapper leaves the applet alive and later retries compete
    // for the same Figma menu. Clean up only this automation helper process.
    if (/超过\s+\d+\s+秒未返回/.test(error.message)) {
      await runCommand("/usr/bin/pkill", ["-TERM", "-f", `${automationAppPath}/Contents/MacOS/applet`], 5_000).catch(() => {});
    }
    throw error;
  }
  if (!fs.existsSync(automationStatusPath)) throw new Error("Figma 自动化 App 未返回启动结果");
  const launchStatus = JSON.parse(fs.readFileSync(automationStatusPath, "utf8"));
  if (!launchStatus.ok) throw new Error(launchStatus.message || "Figma 开发插件启动失败");
  return launchStatus;
}

// Waits for the requested document window and its Development menu instead of
// assuming that every Figma file finishes loading after the same fixed delay.
async function waitForFigmaDocumentReady(target, timeoutMs = figmaReadyTimeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let latestDiagnostic = "";
  let didRequestDevMode = false;
  while (Date.now() < deadline) {
    try {
      const diagnostic = await runAutomation("__diagnose__", target);
      latestDiagnostic = String(diagnostic.message ?? "");
      const targetWindowIsOpen = latestDiagnostic.includes(target.fileName);
      const developmentMenuIsReady = latestDiagnostic.includes("[Development]");
      if (targetWindowIsOpen && developmentMenuIsReady) return;
      if (targetWindowIsOpen && latestDiagnostic.includes("Unavailable in view-only") && !didRequestDevMode) {
        didRequestDevMode = true;
        await reportRecovery(target, "waiting_permission", "检测到只读视图，正在自动切换 Dev Mode");
        await runAutomation("__switch_dev_mode__", target);
        await delay(5_000);
      }
    } catch (error) {
      latestDiagnostic = error.message;
    }
    await delay(figmaReadyPollMs);
  }
  const diagnosticSuffix = latestDiagnostic ? `；最后状态：${latestDiagnostic}` : "";
  throw new Error(`Figma 文件或 Development 菜单在 ${Math.round(timeoutMs / 1000)} 秒内未就绪：${target.fileName}${diagnosticSuffix}`);
}

// Re-imports the canonical manifest when Figma has forgotten or replaced the
// development-plugin registration, then launches the exact collector by name.
async function startCollectorPlugin(target) {
  try {
    await runAutomation(pluginName, target);
  } catch (error) {
    if (!/未找到可用的 Figma 开发插件|Development 菜单不可用/.test(error.message)) throw error;
    await runAutomation("__import__", target);
    await delay(2_000);
    await runAutomation(pluginName, target);
  }
}

// Figma may finish launching a Worker after the plugin menu click returns. A
// missing Worker alone must not trigger another manifest import, which creates
// duplicate Development entries. Import only when diagnostics confirm absence.
async function relaunchCollectorPlugin(target) {
  const diagnostic = await runAutomation("__diagnose__", target);
  const pluginIsRegistered = String(diagnostic.message ?? "").includes(pluginName);
  if (!pluginIsRegistered) {
    await runAutomation("__import__", target);
    await delay(2_000);
  }
  await runAutomation(pluginName, target);
}

// A native Figma plugin loader can remain visible even though no plugin code
// has started. Reusing that window only repeats the same wedged loader, so the
// one permitted recovery is a safe app restart followed by a canonical import.
async function recoverStalledPluginLoader(target) {
  await reportRecovery(target, "restarting_figma", "插件 Loader 未产生 Worker，正在安全重启并重新导入唯一采集插件");
  await restartFigmaSafely(target);
  await waitForFigmaDocumentReady(target, 60_000);
  await runAutomation("__import__", target);
  await delay(2_000);
  await runAutomation(pluginName, target);
}

async function nextTarget() {
  const requestUrl = new URL(`${apiBaseUrl}/api/local-capture/automation/next`);
  const currentTime = Date.now();
  for (const [fileKey, cooldownUntil] of cooldownUntilByFileKey) {
    if (cooldownUntil <= currentTime) {
      cooldownUntilByFileKey.delete(fileKey);
      continue;
    }
    requestUrl.searchParams.append("excludeFileKey", fileKey);
  }
  const response = await fetch(requestUrl, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`本地采集 API 返回 ${response.status}`);
  return (await response.json()).target ?? null;
}

async function reportRecovery(target, recoveryState, lastRecoveryAction, blockingReason = "") {
  const response = await fetch(`${apiBaseUrl}/api/local-capture/automation/jobs/${encodeURIComponent(target.jobId)}/recovery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recoveryState, lastRecoveryAction, blockingReason }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`更新恢复状态失败：本机采集 API 返回 ${response.status}`);
}

async function deferTarget(target, reason, recoveryState, lastRecoveryAction) {
  const response = await fetch(`${apiBaseUrl}/api/local-capture/automation/jobs/${encodeURIComponent(target.jobId)}/skip`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason, recoveryState, lastRecoveryAction, blockingReason: reason }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`标记跳过失败：本机采集 API 返回 ${response.status}`);
  console.warn(`[${new Date().toISOString()}] 已保留并延后：${target.fileName} · ${reason}`);
}

function recoveryDetails(error) {
  const message = String(error?.message ?? error ?? "Figma 自动恢复失败");
  if (/blocked:view_only|Unavailable in view-only|View only|仅查看/i.test(message)) {
    return { state: "waiting_permission", action: "等待账号获得该文件的 Dev Mode 插件权限" };
  }
  if (/blocked:interactive_auth|verification code|two-factor|验证码|CAPTCHA/i.test(message)) {
    return { state: "blocked_external", action: "等待管理员完成验证码或二次验证" };
  }
  if (/blocked:missing_credentials|login_form_unavailable|login_submit_unavailable/i.test(message)) {
    return { state: "blocked_external", action: "等待管理员配置或修复 Figma 登录凭据" };
  }
  if (/Log in|Sign in|登录|password|auth/i.test(message)) {
    return { state: "waiting_auth", action: "正在恢复 Figma 登录会话" };
  }
  if (/Unable to establish connection|network|连接|Failed to fetch/i.test(message)) {
    return { state: "recovering_view", action: "等待网络恢复后重新打开目标页面" };
  }
  if (/Worker 未上线|开发插件|Dev Mode/i.test(message)) {
    return { state: "waiting_worker", action: "等待目标文件 Worker 重新上线" };
  }
  return { state: "recovering_view", action: "正在刷新并重新打开目标 Figma 页面" };
}

async function hasActiveCaptureWrite() {
  const response = await fetch(`${apiBaseUrl}/api/capture/jobs`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) return true;
  const payload = await response.json();
  return (payload.jobs ?? []).some((job) => ["claimed", "running"].includes(job.status))
    || (payload.workers ?? []).some((worker) => worker.online && worker.active_job_id);
}

async function restartFigmaSafely(target) {
  if (await hasActiveCaptureWrite()) throw new Error("仍有 Worker 正在写入，已取消本轮 Figma 重启");
  await reportRecovery(target, "restarting_figma", "没有 Worker 写入，正在安全重启 Figma");
  await runCommand("/usr/bin/osascript", ["-e", "tell application \"Figma\" to quit"], 15_000).catch(() => {});
  await delay(5_000);
  await runCommand("/usr/bin/open", ["-a", "/Applications/Figma.app", target.designUrl], 15_000);
  await delay(8_000);
}

async function recoverFigmaView(target) {
  await reportRecovery(target, "recovering_view", "正在识别登录页、空白页面或阻塞弹窗");
  const recovery = await runAutomation("__recover__", target);
  const recoveryMessage = String(recovery.message ?? "action:refresh_required");
  if (recoveryMessage.startsWith("blocked:")) throw new Error(recoveryMessage);
  if (recoveryMessage === "action:login_submitted") {
    await reportRecovery(target, "waiting_auth", "已提交 Figma 登录，正在等待设计文件恢复");
    await delay(8_000);
  } else if (recoveryMessage === "action:known_popup_dismissed") {
    await reportRecovery(target, "recovering_view", "已关闭已知无破坏性弹窗，正在恢复页面");
    await delay(3_000);
  } else {
    await reportRecovery(target, "recovering_view", "正在刷新 Figma 当前页面");
    await runAutomation("__refresh_view__", target).catch(() => {});
    await delay(5_000);
  }
  await runCommand("/usr/bin/open", ["-a", "/Applications/Figma.app", target.designUrl], 15_000);
  try {
    await waitForFigmaDocumentReady(target, 35_000);
  } catch (error) {
    if (Number(target.recoveryAttemptCount ?? 0) < 2) throw error;
    await restartFigmaSafely(target);
    await waitForFigmaDocumentReady(target, 60_000);
  }
}

// A stale plugin UI can keep sending heartbeats after its capture loop has
// stopped. Treat the launch as ready only when this exact durable job advances.
async function waitForTargetJobClaim(target) {
  const deadline = Date.now() + workerReadyTimeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${apiBaseUrl}/api/capture/jobs`, { signal: AbortSignal.timeout(5_000) });
    if (response.ok) {
      const payload = await response.json();
      const targetJob = (payload.jobs ?? []).find((job) => job.job_id === target.jobId);
      if (targetJob && ["claimed", "running", "complete", "partial"].includes(targetJob.status)) return true;
    }
    await delay(1_000);
  }
  return false;
}

async function launchPluginForTarget(target) {
  isLaunchingPlugin = true;
  try {
    // Figma stores the imported development-plugin path separately from this
    // deployable project. Refresh that registered copy before every launch.
    refreshRegisteredPluginFiles();
    console.log(`[${new Date().toISOString()}] 打开 Figma：${target.fileName} · ${target.scopeLabel}`);
    await runCommand("/usr/bin/open", ["-a", "/Applications/Figma.app", target.designUrl], 15_000);
    try {
      await waitForFigmaDocumentReady(target);
    } catch (readinessError) {
      // A view-only document cannot run a development plugin. Refreshing or
      // restarting would hide the real permission blocker and waste the queue.
      if (/Unavailable in view-only|View only|仅查看/i.test(String(readinessError.message))) throw readinessError;
      await recoverFigmaView(target);
    }
    // LaunchServices preserves the app bundle identity used by macOS Accessibility
    // and Automation permissions. Executing Contents/MacOS/applet directly is denied.
    await startCollectorPlugin(target);
    if (!await waitForTargetJobClaim(target)) {
      // No claim after the full bootstrap window proves that the native loader
      // did not start plugin code. Restart once without cancelling the job.
      await recoverStalledPluginLoader(target);
      if (!await waitForTargetJobClaim(target)) {
        throw new Error(`目标文件 Worker 已打开但任务未被领取：${target.fileName}`);
      }
    }
    cooldownUntilByFileKey.delete(target.fileKey);
    console.log(`[${new Date().toISOString()}] 已启动插件：${target.fileName}`);
  } catch (error) {
    const reason = /开发插件|Dev Mode|Worker 未上线|仍在加载/.test(error.message)
      ? `无法进入 Dev Mode 或启动本地采集插件：${error.message}`
      : `自动打开 Figma 文件失败：${error.message}`;
    const recovery = recoveryDetails(error);
    await deferTarget(target, reason, recovery.state, recovery.action);
    if (["waiting_permission", "blocked_external"].includes(recovery.state)) {
      await runCommand("/usr/bin/osascript", [
        "-e", "on run argv", "-e", "display notification (item 1 of argv) with title \"Figma 采集需要处理\"", "-e", "end run",
        `${target.fileName}：${recovery.action}`,
      ], 10_000).catch(() => {});
    }
    // A file that cannot launch must not monopolize the global automation queue.
    // Keep its resumable job intact and rotate to other files before retrying it.
    cooldownUntilByFileKey.set(target.fileKey, Date.now()
      + (target.completionPolicy === "required" ? 30_000 : failedFileCooldownMs));
  } finally {
    lastOpenedFileKey = target.fileKey;
    lastOpenTime = Date.now();
    isLaunchingPlugin = false;
  }
}

async function poll() {
  if (isLaunchingPlugin) return;
  try {
    const target = await nextTarget();
    if (!target) return;
    if (target.fileKey === lastOpenedFileKey && Date.now() - lastOpenTime < sameFileRetryMs) return;
    await launchPluginForTarget(target);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] 自动采集代理：${error.message}`);
  }
}

acquireAutomationAgentLock();
console.log(`Figma 插件自动采集代理已启动：${apiBaseUrl}`);
await poll();
const timer = setInterval(poll, pollIntervalMs);
await new Promise((resolve) => {
  process.once("SIGTERM", resolve);
  process.once("SIGINT", resolve);
});
clearInterval(timer);
releaseAutomationAgentLock();
