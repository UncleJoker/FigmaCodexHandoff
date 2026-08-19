// Queues only top-level Figma deliverables changed since the nearest historical version before a cutoff date.
import { queueRecentFileChanges } from "../service/recent-capture-service.mjs";

const [fileKey, cutoffDate] = process.argv.slice(2);
if (!fileKey || !cutoffDate) {
  throw new Error("用法：npm run capture:recent -- <File Key> <YYYY-MM-DD>");
}

const result = await queueRecentFileChanges({ fileKey, cutoffDate });
console.log(JSON.stringify(result, null, 2));
