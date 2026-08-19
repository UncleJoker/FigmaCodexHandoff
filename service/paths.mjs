// Centralizes local-only storage paths so runtime data never leaks into source control.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serviceDirectory = path.dirname(fileURLToPath(import.meta.url));

export const projectDirectory = path.resolve(serviceDirectory, "..");
export const configDirectory = path.join(projectDirectory, "config");
export const localConfigPath = path.join(configDirectory, "local.json");
export const storageDirectory = path.join(projectDirectory, "storage");
export const databasePath = path.join(storageDirectory, "handoff.sqlite");
export const syncLockPath = path.join(storageDirectory, "sync.lock");
export const snapshotsDirectory = path.join(storageDirectory, "snapshots");
export const contextsDirectory = path.join(storageDirectory, "contexts");
export const aiContextsDirectory = path.join(storageDirectory, "ai-contexts");
export const assetsDirectory = path.join(storageDirectory, "assets");
export const previewsDirectory = path.join(storageDirectory, "previews");
export const bundlesDirectory = path.join(storageDirectory, "bundles");
export const groupPreviewsDirectory = path.join(storageDirectory, "group-previews");
export const groupBundlesDirectory = path.join(storageDirectory, "group-bundles");
export const legacyUnmappedDirectory = path.join(storageDirectory, "legacy-unmapped");
export const logsDirectory = path.join(projectDirectory, "logs");

// Persists portable project-relative paths while still reading legacy absolute paths from older snapshots.
export function toStoredPath(candidate) {
  if (!candidate) return candidate;
  const absolutePath = path.isAbsolute(candidate) ? candidate : path.resolve(projectDirectory, candidate);
  const relativePath = path.relative(projectDirectory, absolutePath);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) return candidate;
  return relativePath.split(path.sep).join("/");
}

export function resolveProjectPath(candidate) {
  if (!candidate) return candidate;
  if (!path.isAbsolute(candidate)) return path.resolve(projectDirectory, candidate);
  if (fs.existsSync(candidate)) return candidate;
  const storageMarker = `${path.sep}storage${path.sep}`;
  const storageIndex = candidate.lastIndexOf(storageMarker);
  if (storageIndex >= 0) return path.join(projectDirectory, candidate.slice(storageIndex + 1));
  return candidate;
}
