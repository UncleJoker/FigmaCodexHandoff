// Builds immutable Codex handoff archives and short-lived, screen-scoped download links.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ZipArchive } from "archiver";
import { dbGet } from "./database.mjs";
import { loadConfig, requireBundleSecret } from "./config.mjs";
import { ensureAiContext } from "./mcp-client.mjs";
import { bundlesDirectory, resolveProjectPath } from "./paths.mjs";
import { sanitizeFilename } from "./normalizer.mjs";
import { pageScopedDirectory } from "./storage-layout.mjs";

const handoffInstructionVersion = "v2-temp-cleanup-no-figma-read";

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(resolveProjectPath(filePath), "utf8"));
}

function implementationPrompt(context, aiSource) {
  return `# Implement ${context.frame.name}

Use the files in this bundle as the complete Figma handoff for this screen.

Do not call Figma MCP, Figma REST APIs, browser automation, or reopen the Figma source URL. The URL below is provenance only; this downloaded bundle is the authoritative and complete input for this task.

## Required reading

1. Inspect screen.png for visual fidelity.
2. Read context.json and elements.json before changing production code.
3. Read variables.json, annotations.json, components.json, element-assets.json, and mcp-design-context.md.
4. Inspect every asset in assets/ and reuse the original Figma content. Reconstruct vector icons from element-assets.json and the complete parent-child tree in elements.json.
5. In the target repository, read its AGENTS.md and applicable skills before editing.

## KCLiOS implementation constraints

- Use UIKit with SnapKit for ordinary UIView layout.
- Derive one scale from the design canvas and apply it to geometry, typography, radii, strokes and hit areas.
- Reuse AppFont, AppTheme, AppAppearance and existing navigation/sheet infrastructure.
- Export production image assets as transparent @2x and @3x PNG where required.
- Add accessibility identifiers and labels according to the repository naming rules.
- Preserve the existing architecture and make the smallest complete production change.

## Source

- Figma: ${context.file.sourceUrl}
- File: ${context.file.name}
- Page: ${context.page.name}
- Frame: ${context.frame.name} (${context.frame.id})
- Canvas: ${context.canvas?.width ?? 0} × ${context.canvas?.height ?? 0}
- Snapshot: ${context.file.version}
- AI context source: ${aiSource}

Validate the final implementation against screen.png on small and large supported devices.`;
}

function assetFilename(asset, index) {
  const extension = path.extname(asset.path || "") || ".bin";
  return `${String(index + 1).padStart(3, "0")}-${sanitizeFilename(asset.imageRef || asset.hash || "asset")}${extension}`;
}

async function writeArchive(destinationPath, entries) {
  await fs.promises.mkdir(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${Date.now()}`;
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(temporaryPath, { mode: 0o600 });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);
    archive.pipe(output);
    for (const entry of entries) {
      const entryPath = resolveProjectPath(entry.path);
      if (entryPath && fs.existsSync(entryPath)) archive.file(entryPath, { name: entry.name });
      else archive.append(entry.content ?? "", { name: entry.name });
    }
    archive.finalize();
  });
  fs.renameSync(temporaryPath, destinationPath);
}

export function decodeBundleId(bundleId) {
  try {
    return JSON.parse(Buffer.from(bundleId, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function signBundleId(bundleId, expires) {
  return createBundleSignature(bundleId, expires, requireBundleSecret());
}

export function createBundleSignature(bundleId, expires, secret) {
  return crypto.createHmac("sha256", secret).update(`${bundleId}:${expires}`).digest("base64url");
}

export function verifyBundleSignature(bundleId, expires, signature, secret = null) {
  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return { valid: false, expired: true };
  const expected = secret ? createBundleSignature(bundleId, expires, secret) : signBundleId(bundleId, expires);
  const suppliedBuffer = Buffer.from(String(signature ?? ""));
  const expectedBuffer = Buffer.from(expected);
  if (suppliedBuffer.length !== expectedBuffer.length) return { valid: false, expired: false };
  return { valid: crypto.timingSafeEqual(suppliedBuffer, expectedBuffer), expired: false };
}

export function bundlePathFor(screenId, nodeHash, instructionVersion = null) {
  const screen = dbGet("SELECT file_key, page_id, page_name, node_id FROM screens WHERE screen_id = ?", [screenId]);
  if (!screen) return null;
  return path.join(
    pageScopedDirectory(bundlesDirectory, screen.file_key, screen.page_name, screen.page_id),
    `${sanitizeFilename(screen.node_id)}-${nodeHash.slice(0, 16)}${instructionVersion ? `-${sanitizeFilename(instructionVersion)}` : ""}.zip`,
  );
}

export async function ensureScreenBundle(screenId) {
  const screen = dbGet("SELECT * FROM screens WHERE screen_id = ?", [screenId]);
  if (!screen) throw new Error("找不到指定 UI。");
  const aiContext = await ensureAiContext(screen);
  const context = readJson(screen.context_path);
  const destinationPath = bundlePathFor(screenId, screen.node_hash, handoffInstructionVersion);
  if (!destinationPath) throw new Error("无法创建 Bundle 路径。");

  if (!fs.existsSync(destinationPath)) {
    const aiContextPath = resolveProjectPath(aiContext.context_path);
    const mcpText = aiContextPath && fs.existsSync(aiContextPath)
      ? fs.readFileSync(aiContextPath, "utf8")
      : "MCP context unavailable.";
    const entries = [
      { name: "implementation-prompt.md", content: implementationPrompt(context, aiContext.source) },
      { name: "context.json", content: JSON.stringify({ ...context, mcpDesignContext: undefined }, null, 2) },
      { name: "elements.json", content: JSON.stringify(context.elements ?? [], null, 2) },
      { name: "variables.json", content: JSON.stringify(context.variables ?? {}, null, 2) },
      { name: "annotations.json", content: JSON.stringify(context.annotations ?? [], null, 2) },
      { name: "components.json", content: JSON.stringify(context.components ?? [], null, 2) },
      { name: "element-assets.json", content: JSON.stringify(context.elementAssets ?? [], null, 2) },
      { name: "mcp-design-context.md", content: mcpText },
    ];
    if (screen.preview_path && fs.existsSync(resolveProjectPath(screen.preview_path))) entries.push({ name: "screen.png", path: screen.preview_path });
    for (const imageExport of context.imageExports ?? []) {
      if (imageExport.path && fs.existsSync(resolveProjectPath(imageExport.path))) {
        entries.push({ name: imageExport.bundleName, path: imageExport.path });
      }
    }
    (context.assets ?? []).forEach((asset, index) => {
      if (asset.path && fs.existsSync(resolveProjectPath(asset.path))) entries.push({ name: `assets/${assetFilename(asset, index)}`, path: asset.path });
    });
    await writeArchive(destinationPath, entries);
  }

  const config = loadConfig();
  const bundleId = Buffer.from(JSON.stringify({ screenId, nodeHash: screen.node_hash, instructionVersion: handoffInstructionVersion }), "utf8").toString("base64url");
  const expires = Math.floor(Date.now() / 1000) + 30 * 60;
  const signature = signBundleId(bundleId, expires);
  const baseUrl = String(config.publicBaseUrl).replace(/\/$/, "");
  const downloadUrl = `${baseUrl}/ai-bundles/${bundleId}?expires=${expires}&signature=${encodeURIComponent(signature)}`;
  const copyText = `请实现 Figma UI「${context.frame.name}」。本次任务只能使用下载的交付包；禁止调用 Figma MCP、Figma REST API、浏览器自动化或重新读取下面的 Figma 原地址。原地址只用于溯源，不是本次任务的数据源。\n\n先把完整设计交付包下载到系统临时目录并解压：\n\n\`\`\`bash\nHANDOFF_TMP_DIR="$(mktemp -d /tmp/figma-codex-handoff.XXXXXX)"\ncurl -fL '${downloadUrl}' -o "$HANDOFF_TMP_DIR/handoff.zip"\nmkdir -p "$HANDOFF_TMP_DIR/package"\nunzip -q "$HANDOFF_TMP_DIR/handoff.zip" -d "$HANDOFF_TMP_DIR/package"\nprintf '%s\\n' "$HANDOFF_TMP_DIR/package"\n\`\`\`\n\n记录命令输出的临时目录绝对路径。必须依次读取其中的 implementation-prompt.md、screen.png、context.json、elements.json、element-assets.json、variables.json、annotations.json、components.json、mcp-design-context.md 和 assets/，然后按目标仓库 AGENTS.md 实现并验证。需要落地的正式图片资源应复制到目标项目，不能继续引用临时目录。\n\n任务实现和验证完成后，使用刚才记录的实际临时目录路径删除整个临时交付目录（包括 ZIP 和解压资源），例如：\n\n\`\`\`bash\nrm -rf -- "$HANDOFF_TMP_DIR"\n\`\`\`\n\n不要使用通配符清理，也不要删除已复制到目标项目的正式资源。\n\nFigma source（仅溯源，禁止通过 MCP/REST/浏览器读取）: ${context.file.sourceUrl}\nBundle link expires in 30 minutes.`;
  return { bundleId, bundlePath: destinationPath, expires, signature, downloadUrl, copyText, aiContextSource: aiContext.source };
}
