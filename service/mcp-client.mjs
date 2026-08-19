// Enriches changed screens with Figma Desktop MCP context while enforcing a conservative budget.
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { dbGet, dbRun } from "./database.mjs";
import { loadConfig } from "./config.mjs";
import { aiContextsDirectory, resolveProjectPath, toStoredPath } from "./paths.mjs";
import { pageScopedDirectory } from "./storage-layout.mjs";

const recentCalls = [];
let cachedToolNames = null;

function todayKey() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
}

function consumeBudget(config) {
  const now = Date.now();
  while (recentCalls.length && recentCalls[0] < now - 60_000) recentCalls.shift();
  if (recentCalls.length >= config.mcpPerMinuteLimit) {
    throw new Error("MCP 每分钟调用额度已满，请稍后重试。");
  }
  const day = todayKey();
  const usage = dbGet("SELECT call_count FROM mcp_usage WHERE usage_day = ?", [day]);
  if ((usage?.call_count ?? 0) >= config.mcpDailyLimit) {
    throw new Error("MCP 今日安全调用额度已用完，已降级为 REST 上下文。");
  }
  dbRun(
    `INSERT INTO mcp_usage(usage_day, call_count, updated_at) VALUES(?, 1, ?)
     ON CONFLICT(usage_day) DO UPDATE SET call_count = call_count + 1, updated_at = excluded.updated_at`,
    [day, new Date().toISOString()],
  );
  recentCalls.push(now);
}

async function withMcpClient(operation) {
  const config = loadConfig();
  const transport = new StreamableHTTPClientTransport(new URL(config.mcpUrl));
  const client = new Client({ name: "figma-codex-handoff", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: 15_000 });
    return await operation(client, config);
  } finally {
    await transport.close().catch(() => {});
  }
}

export async function inspectMcpStatus() {
  try {
    return await withMcpClient(async (client) => {
      const listed = await client.listTools({}, { timeout: 15_000 });
      cachedToolNames = listed.tools.map((tool) => tool.name);
      return {
        available: true,
        tools: cachedToolNames,
        hasDesignContext: cachedToolNames.includes("get_design_context"),
      };
    });
  } catch (error) {
    return { available: false, tools: [], hasDesignContext: false, error: error.message };
  }
}

function resultText(result) {
  return (result.content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n\n")
    .trim();
}

export async function fetchDesignContext(fileKey, nodeId) {
  return withMcpClient(async (client, config) => {
    if (!cachedToolNames) {
      const listed = await client.listTools({}, { timeout: 15_000 });
      cachedToolNames = listed.tools.map((tool) => tool.name);
    }
    if (!cachedToolNames.includes("get_design_context")) {
      throw new Error("Figma Desktop MCP 未提供 get_design_context。");
    }
    consumeBudget(config);
    const result = await client.callTool(
      { name: "get_design_context", arguments: { fileKey, nodeId } },
      undefined,
      { timeout: 90_000 },
    );
    const text = resultText(result);
    if (!text) throw new Error("Figma Desktop MCP 返回了空上下文。");
    if (text.length > 2_000_000) throw new Error("MCP 上下文超过 2MB，已改用 REST 上下文。");
    return text;
  });
}

export function buildRestFallbackContext(screenContext) {
  const elementCount = countElements(screenContext.elements);
  return [
    "# REST fallback design context",
    "",
    "Figma Desktop MCP 当前不可用。以下结构仍包含实现此 UI 所需的可见布局、样式、文字和资源索引。",
    "",
    `- Screen: ${screenContext.frame.name}`,
    `- Figma: ${screenContext.file.sourceUrl}`,
    `- Canvas: ${screenContext.canvas?.width ?? 0} × ${screenContext.canvas?.height ?? 0}`,
    `- Elements: ${elementCount}`,
    `- Assets: ${screenContext.assets?.length ?? 0}`,
    `- Annotations: ${screenContext.annotations?.length ?? 0}`,
    "",
    "完整数据见 context.json 与 elements.json。",
  ].join("\n");
}

function countElements(elements) {
  return (elements ?? []).reduce((total, element) => total + 1 + countElements(element.children), 0);
}

export async function ensureAiContext(screen, { force = false } = {}) {
  const existing = dbGet(
    "SELECT * FROM ai_contexts WHERE screen_id = ? AND node_hash = ?",
    [screen.screen_id, screen.node_hash],
  );
  if (!force && existing?.context_path && fs.existsSync(resolveProjectPath(existing.context_path))) return existing;

  const screenContext = JSON.parse(fs.readFileSync(resolveProjectPath(screen.context_path), "utf8"));
  const aiDirectory = pageScopedDirectory(
    aiContextsDirectory,
    screen.file_key,
    screen.page_name,
    screen.page_id,
  );
  fs.mkdirSync(aiDirectory, { recursive: true, mode: 0o700 });
  const contextPath = path.join(aiDirectory, `${screen.node_hash}.md`);
  let content;
  let source;
  let errorMessage = null;

  try {
    content = await fetchDesignContext(screen.file_key, screen.node_id);
    source = "figma-desktop-mcp";
  } catch (error) {
    errorMessage = error.message;
    content = buildRestFallbackContext(screenContext);
    source = "rest-fallback";
  }

  fs.writeFileSync(contextPath, content, { mode: 0o600 });
  dbRun(
    `INSERT INTO ai_contexts(screen_id, node_hash, status, context_path, source, error_message, generated_at)
     VALUES(?, ?, 'ready', ?, ?, ?, ?)
     ON CONFLICT(screen_id, node_hash) DO UPDATE SET
       status = excluded.status,
       context_path = excluded.context_path,
       source = excluded.source,
       error_message = excluded.error_message,
       generated_at = excluded.generated_at`,
    [screen.screen_id, screen.node_hash, toStoredPath(contextPath), source, errorMessage, new Date().toISOString()],
  );
  return dbGet("SELECT * FROM ai_contexts WHERE screen_id = ? AND node_hash = ?", [screen.screen_id, screen.node_hash]);
}
