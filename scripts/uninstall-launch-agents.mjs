// Removes only the LaunchAgents owned by this local handoff project.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const labels = [
  "com.kclios.figma-codex-handoff.web",
  "com.kclios.figma-codex-handoff.service",
  "com.kclios.figma-codex-handoff.caddy",
];
for (const label of labels) {
  const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
  spawnSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}`, plistPath], { stdio: "ignore" });
  if (fs.existsSync(plistPath)) fs.unlinkSync(plistPath);
  console.log(`已移除 ${label}`);
}
