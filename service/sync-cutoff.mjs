// Defines the file-level date boundary used by both scheduled and manual synchronization.
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

export function parseSyncCutoffDate(value) {
  const dateText = String(value ?? "").trim();
  if (!datePattern.test(dateText)) throw new Error("同步起始日期必须使用 YYYY-MM-DD 格式。");
  const instant = new Date(`${dateText}T00:00:00+08:00`);
  if (Number.isNaN(instant.getTime()) || instant.toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" }) !== dateText) {
    throw new Error("同步起始日期不是有效日期。");
  }
  return instant;
}

export function fileTimestamp(file) {
  return file.last_modified ?? file.lastModified ?? file.last_touched_at ?? file.lastTouchedAt ?? file.version ?? null;
}

export function isFileInsideSyncWindow(file, cutoffDate) {
  const timestamp = fileTimestamp(file);
  if (!timestamp) return false;
  const modifiedAt = new Date(timestamp);
  if (Number.isNaN(modifiedAt.getTime())) return false;
  return modifiedAt.getTime() >= parseSyncCutoffDate(cutoffDate).getTime();
}

export function classifyFileForSync(file, config) {
  const overrideKeys = new Set(config.cutoffOverrideFileKeys ?? []);
  if (overrideKeys.has(file.key)) return { allowed: true, overridden: true, timestamp: fileTimestamp(file) };
  return {
    allowed: isFileInsideSyncWindow(file, config.syncCutoffDate),
    overridden: false,
    timestamp: fileTimestamp(file),
  };
}
