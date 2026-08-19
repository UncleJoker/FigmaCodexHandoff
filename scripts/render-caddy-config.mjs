// Renders the no-login, CIDR-restricted Caddy configuration from local non-secret settings.
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../service/config.mjs";
import { projectDirectory } from "../service/paths.mjs";

const config = loadConfig();
if (config.authMode !== "cidr-only") throw new Error("局域网部署要求 authMode 为 cidr-only。");
const publicUrl = new URL(config.publicBaseUrl);
if (publicUrl.protocol !== "https:") throw new Error("完整浏览器功能要求局域网地址使用 https://。");
const host = publicUrl.hostname;
const port = publicUrl.port || "8443";
const allowedCidrs = config.allowedCidrs.join(" ");
const templatePath = path.join(projectDirectory, "deploy", "Caddyfile.template");
const destination = path.join(projectDirectory, "deploy", "Caddyfile.local");
const rendered = fs.readFileSync(templatePath, "utf8")
  .replaceAll("{{LAN_HOST}}", host)
  .replaceAll("{{LAN_PORT}}", port)
  .replaceAll("{{WEB_PORT}}", String(config.webPort ?? 8787))
  .replaceAll("{{ALLOWED_CIDRS}}", allowedCidrs);
fs.writeFileSync(destination, rendered, { mode: 0o600 });
console.log(`Caddy 配置已生成：${destination}`);
