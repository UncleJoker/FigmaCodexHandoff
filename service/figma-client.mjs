// Provides rate-aware, read-only access to the Figma REST API.
const figmaApiBaseUrl = "https://api.figma.com/v1";
const maximumInlineRetryDelayMs = 60_000;
let sharedRateLimitUntil = 0;

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function rateLimitError(retryAt) {
  const error = new Error(`Figma API 请求已达上限，可在 ${new Date(retryAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })} 后重试。`);
  error.code = "FIGMA_RATE_LIMITED";
  error.retryAt = retryAt;
  return error;
}

function isRetryableTransportError(error) {
  const message = String(error?.message ?? "").toLowerCase();
  return ["AbortError", "TimeoutError", "TypeError", "SyntaxError"].includes(error?.name)
    || ["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET"].includes(error?.cause?.code)
    || message.includes("terminated")
    || message.includes("timeout")
    || message.includes("fetch failed");
}

export class FigmaClient {
  constructor(token, { maxRetries = 5 } = {}) {
    this.token = token;
    this.maxRetries = maxRetries;
  }

  async request(pathname, { optional = false, timeoutMs = 60_000 } = {}) {
    let attempt = 0;
    while (true) {
      if (Date.now() < sharedRateLimitUntil) throw rateLimitError(sharedRateLimitUntil);
      try {
        const response = await fetch(`${figmaApiBaseUrl}${pathname}`, {
          headers: {
            "X-Figma-Token": this.token,
            Accept: "application/json",
            "Accept-Encoding": "identity",
            "User-Agent": "FigmaCodexHandoff/1.0",
          },
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (response.ok) return await response.json();
        if (optional && [400, 403, 404].includes(response.status)) return null;

        if (response.status === 429 && attempt < this.maxRetries) {
          const retrySeconds = Number(response.headers.get("retry-after")) || 5;
          const retryDelayMs = Math.max(1_000, retrySeconds * 1000);
          sharedRateLimitUntil = Date.now() + retryDelayMs;
          if (retryDelayMs > maximumInlineRetryDelayMs) throw rateLimitError(sharedRateLimitUntil);
          attempt += 1;
          await sleep(retryDelayMs);
          sharedRateLimitUntil = 0;
          continue;
        }

        if (response.status >= 500 && attempt < this.maxRetries) {
          attempt += 1;
          await sleep(Math.min(30_000, 1000 * 2 ** attempt));
          continue;
        }

        const body = await response.text();
        throw new Error(`Figma API ${response.status}: ${body.slice(0, 500)}`);
      } catch (error) {
        if (!isRetryableTransportError(error) || attempt >= this.maxRetries) throw error;
        attempt += 1;
        await sleep(Math.min(30_000, 1000 * 2 ** attempt));
      }
    }
  }

  getTeamProjects(teamId) {
    return this.request(`/teams/${encodeURIComponent(teamId)}/projects`);
  }

  getProjectFiles(projectId) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/files?branch_data=false`);
  }

  getFile(fileKey) {
    return this.request(`/files/${encodeURIComponent(fileKey)}?branch_data=false`, { timeoutMs: 10 * 60_000 });
  }

  getFileIndex(fileKey, depth = 2) {
    const query = new URLSearchParams({ branch_data: "false", depth: String(depth) });
    return this.request(`/files/${encodeURIComponent(fileKey)}?${query.toString()}`, { timeoutMs: 10 * 60_000 });
  }

  async getFileNodes(fileKey, nodeIds) {
    const merged = { nodes: {} };
    for (let index = 0; index < nodeIds.length; index += 5) {
      const ids = nodeIds.slice(index, index + 5).join(",");
      const query = new URLSearchParams({ ids, geometry: "paths" });
      const payload = await this.request(
        `/files/${encodeURIComponent(fileKey)}/nodes?${query.toString()}`,
        { timeoutMs: 10 * 60_000 },
      );
      for (const field of ["name", "lastModified", "version", "components", "componentSets", "styles"]) {
        if (merged[field] === undefined && payload[field] !== undefined) merged[field] = payload[field];
      }
      Object.assign(merged.nodes, payload.nodes ?? {});
    }
    return merged;
  }

  getFilePageIndex(fileKey, pageId) {
    const query = new URLSearchParams({ ids: pageId, depth: "1" });
    return this.request(`/files/${encodeURIComponent(fileKey)}/nodes?${query.toString()}`, { timeoutMs: 10 * 60_000 });
  }

  async getFileNodeChildren(fileKey, nodeIds) {
    const merged = { nodes: {} };
    for (let index = 0; index < nodeIds.length; index += 200) {
      const ids = nodeIds.slice(index, index + 200).join(",");
      const query = new URLSearchParams({ ids, depth: "1" });
      const payload = await this.request(
        `/files/${encodeURIComponent(fileKey)}/nodes?${query.toString()}`,
        { timeoutMs: 10 * 60_000 },
      );
      Object.assign(merged.nodes, payload.nodes ?? {});
    }
    return merged;
  }

  getFileMetadata(fileKey) {
    return this.request(`/files/${encodeURIComponent(fileKey)}/meta`);
  }

  getImageFills(fileKey) {
    return this.request(`/files/${encodeURIComponent(fileKey)}/images`, { optional: true, timeoutMs: 10 * 60_000 });
  }

  getDevResources(fileKey) {
    return this.request(`/files/${encodeURIComponent(fileKey)}/dev_resources`, { optional: true });
  }

  async renderNodes(fileKey, nodeIds, { format = "png", scale = 2 } = {}) {
    if (!nodeIds.length) return {};
    const rendered = {};
    for (let index = 0; index < nodeIds.length; index += 50) {
      const ids = nodeIds.slice(index, index + 50).join(",");
      const query = new URLSearchParams({ ids, format, scale: String(scale), use_absolute_bounds: "true" });
      const payload = await this.request(`/images/${encodeURIComponent(fileKey)}?${query.toString()}`);
      Object.assign(rendered, payload.images ?? {});
    }
    return rendered;
  }
}

export async function downloadBinary(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
  if (!response.ok) throw new Error(`资源下载失败 ${response.status}: ${url}`);
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    mimeType: response.headers.get("content-type")?.split(";")[0] || "application/octet-stream",
  };
}
