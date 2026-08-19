// Stores the Figma Desktop login only in the current macOS user's Keychain.
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { stdin, stdout } from "node:process";
import { keychainService, readKeychainSecret } from "../service/config.mjs";

function storeEmail(emailAddress) {
  const result = spawnSync(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-s", keychainService, "-a", "figma-login-email", "-w", emailAddress],
    { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error("写入 Figma 登录邮箱失败。");
}

function storePasswordInteractively() {
  const result = spawnSync(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-s", keychainService, "-a", "figma-login-password", "-w"],
    { stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error("写入 Figma 登录密码失败。");
}

const prompt = readline.createInterface({ input: stdin, output: stdout });
try {
  console.log("\n配置 Figma Desktop 自动恢复登录\n");
  console.log("请先在 Figma 后台更换曾暴露的密码，再录入新密码。凭据只保存在当前 Mac 的 Keychain。\n");
  const currentEmail = readKeychainSecret("figma-login-email");
  const emailAddress = (await prompt.question(`Figma 登录邮箱${currentEmail ? `（回车保留 ${currentEmail}）` : ""}：`)).trim() || currentEmail;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)) throw new Error("Figma 登录邮箱格式无效。");
  storeEmail(emailAddress);
  console.log("看到 password data for new item: 后输入新密码并回车；终端不会显示输入内容。");
  storePasswordInteractively();
  if (!readKeychainSecret("figma-login-password")) throw new Error("Figma 登录密码不能为空。");
  console.log("Figma 自动恢复登录凭据已安全写入 Keychain。");
} catch (error) {
  console.error(`\n配置失败：${error.message}`);
  process.exitCode = 1;
} finally {
  prompt.close();
}
