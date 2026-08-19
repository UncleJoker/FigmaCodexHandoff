// Receives oversized localhost plugin payloads in bounded compressed chunks and consumes them once.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { storageDirectory } from "./paths.mjs";

const uploadDirectory = path.join(storageDirectory, ".capture-uploads");
const maximumChunkBytes = 8 * 1024 * 1024;
const maximumCompressedBytes = 512 * 1024 * 1024;
const maximumExpandedBytes = 512 * 1024 * 1024;
const staleUploadAgeMs = 60 * 60 * 1000;

function validatedUploadId(value) {
  const uploadId = String(value ?? "");
  if (!/^[A-Za-z0-9-]{16,80}$/.test(uploadId)) throw new Error("分片上传 ID 无效。");
  return uploadId;
}

function uploadPaths(uploadId) {
  const safeId = validatedUploadId(uploadId);
  return {
    bodyPath: path.join(uploadDirectory, `${safeId}.body`),
    metadataPath: path.join(uploadDirectory, `${safeId}.json`),
  };
}

function removeUpload(paths) {
  for (const candidate of [paths.bodyPath, paths.metadataPath]) {
    try {
      fs.unlinkSync(candidate);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function cleanupStaleUploads() {
  fs.mkdirSync(uploadDirectory, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - staleUploadAgeMs;
  for (const entry of fs.readdirSync(uploadDirectory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const candidate = path.join(uploadDirectory, entry.name);
    try {
      if (fs.statSync(candidate).mtimeMs < cutoff) fs.unlinkSync(candidate);
    } catch {
      // A concurrent one-shot consumer may remove the file between listing and inspection.
    }
  }
}

async function readBoundedChunk(request) {
  const chunks = [];
  let byteSize = 0;
  for await (const chunk of request) {
    byteSize += chunk.length;
    if (byteSize > maximumChunkBytes) throw new Error("单个上传分片超过 8 MB。");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function appendChunkedJsonUpload(request, uploadId, chunkIndex) {
  cleanupStaleUploads();
  const index = Number(chunkIndex);
  const totalChunks = Number(request.headers["x-upload-total"]);
  const encoding = String(request.headers["x-upload-encoding"] ?? "identity").toLowerCase();
  if (!Number.isInteger(index) || index < 0) throw new Error("上传分片序号无效。");
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 128) throw new Error("上传分片总数无效。");
  if (!["gzip", "identity"].includes(encoding)) throw new Error("上传压缩格式无效。");

  const paths = uploadPaths(uploadId);
  if (index === 0) removeUpload(paths);
  const metadata = index === 0
    ? { nextIndex: 0, totalChunks, encoding, compressedBytes: 0 }
    : JSON.parse(fs.readFileSync(paths.metadataPath, "utf8"));
  if (metadata.nextIndex !== index || metadata.totalChunks !== totalChunks || metadata.encoding !== encoding) {
    throw new Error("上传分片顺序不连续，请重新采集当前 UI。");
  }

  const bytes = await readBoundedChunk(request);
  if (metadata.compressedBytes + bytes.length > maximumCompressedBytes) throw new Error("单个 UI 的压缩数据超过 512 MB。");
  fs.appendFileSync(paths.bodyPath, bytes, { mode: 0o600 });
  const nextMetadata = {
    ...metadata,
    nextIndex: index + 1,
    compressedBytes: metadata.compressedBytes + bytes.length,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(paths.metadataPath, JSON.stringify(nextMetadata), { mode: 0o600 });
  return { received: nextMetadata.nextIndex, totalChunks, complete: nextMetadata.nextIndex === totalChunks };
}

export function consumeChunkedJsonUpload(uploadId) {
  cleanupStaleUploads();
  const paths = uploadPaths(uploadId);
  try {
    const metadata = JSON.parse(fs.readFileSync(paths.metadataPath, "utf8"));
    if (metadata.nextIndex !== metadata.totalChunks) throw new Error("UI 分片尚未上传完整。");
    const compressed = fs.readFileSync(paths.bodyPath);
    if (compressed.length > maximumCompressedBytes) throw new Error("单个 UI 的压缩数据超过 512 MB。");
    const expanded = metadata.encoding === "gzip" ? zlib.gunzipSync(compressed) : compressed;
    if (expanded.length > maximumExpandedBytes) throw new Error("单个 UI 解压后超过 512 MB。");
    return JSON.parse(expanded.toString("utf8"));
  } finally {
    removeUpload(paths);
  }
}
