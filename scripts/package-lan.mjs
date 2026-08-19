// Produces a credential-free, integrity-checked Apple Silicon offline deployment archive.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ZipArchive } from "archiver";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const storageDirectory = path.join(projectDirectory, "storage");
const releasesDirectory = path.join(projectDirectory, "releases");
const nodeVersion = "24.18.1";
const caddyVersion = "2.11.4";
const packageDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date()).replaceAll("-", "");
const archiveName = `FigmaCodexHandoff-LAN-arm64-${packageDate}.zip`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.status !== 0) throw new Error(`${command} 失败：${result.stderr || result.stdout}`);
  return result.stdout;
}

function liveSyncPid() {
  const lockPath = path.join(storageDirectory, "sync.lock");
  if (!fs.existsSync(lockPath)) return null;
  try {
    const pid = Number(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid);
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function fileDigest(filePath, algorithm = "sha256") {
  return crypto.createHash(algorithm).update(fs.readFileSync(filePath)).digest("hex");
}

function sha256(filePath) {
  return fileDigest(filePath, "sha256");
}

async function downloadVerified(url, checksumsUrl, checksumFilename, destination) {
  const [archiveResponse, checksumsResponse] = await Promise.all([fetch(url), fetch(checksumsUrl)]);
  if (!archiveResponse.ok) throw new Error(`运行时下载失败 ${archiveResponse.status}: ${url}`);
  if (!checksumsResponse.ok) throw new Error(`校验表下载失败 ${checksumsResponse.status}: ${checksumsUrl}`);
  const checksums = await checksumsResponse.text();
  const expected = checksums.split(/\r?\n/).find((line) => line.trim().endsWith(checksumFilename))?.trim().split(/\s+/)[0];
  if (!expected) throw new Error(`校验表中找不到 ${checksumFilename}`);
  fs.writeFileSync(destination, Buffer.from(await archiveResponse.arrayBuffer()), { mode: 0o600 });
  const checksumAlgorithm = expected.length === 128 ? "sha512" : "sha256";
  const actual = fileDigest(destination, checksumAlgorithm);
  if (actual !== expected) throw new Error(`${checksumFilename} SHA-256 校验失败。`);
}

function copyProject(destination) {
  const includedDirectories = [
    ".openai", "app", "build", "config", "deploy", "public", "scripts", "service", "shared", "tests", "worker",
  ];
  const includedFiles = [
    ".gitignore", "README.md", "drizzle.config.ts", "eslint.config.mjs", "next-env.d.ts",
    "next.config.ts", "package-lock.json", "package.json", "postcss.config.mjs", "tsconfig.json", "vite.config.ts",
  ];
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const directory of includedDirectories) {
    const source = path.join(projectDirectory, directory);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(destination, directory), {
      recursive: true,
      filter: (candidate) => path.basename(candidate) !== "local.json" && path.basename(candidate) !== "Caddyfile.local",
    });
  }
  for (const filename of includedFiles) {
    const source = path.join(projectDirectory, filename);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(destination, filename));
  }
}

function copyStableStorage(destination) {
  fs.cpSync(storageDirectory, destination, {
    recursive: true,
    filter: (candidate) => {
      const basename = path.basename(candidate);
      if (["sync.lock", "handoff.sqlite-wal", "handoff.sqlite-shm", "handoff.db"].includes(basename)) return false;
      if (basename.startsWith(".tmp-") || candidate.includes(`${path.sep}legacy-unmapped${path.sep}`)) return false;
      return true;
    },
  });
}

async function prepareRuntimes(stageDirectory) {
  const runtimeDirectory = path.join(stageDirectory, "runtime");
  fs.mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
  const localNodeDirectory = path.join(projectDirectory, "runtime", `node-v${nodeVersion}-darwin-arm64`);
  const localCaddyDirectory = path.join(projectDirectory, "runtime", `caddy-v${caddyVersion}-darwin-arm64`);
  if (fs.existsSync(path.join(localNodeDirectory, "bin", "node")) && fs.existsSync(path.join(localCaddyDirectory, "caddy"))) {
    const localNodeVersion = run(path.join(localNodeDirectory, "bin", "node"), ["--version"]).trim();
    const localCaddyVersion = run(path.join(localCaddyDirectory, "caddy"), ["version"]).trim();
    if (localNodeVersion === `v${nodeVersion}` && localCaddyVersion.startsWith(`v${caddyVersion} `)) {
      fs.cpSync(localNodeDirectory, path.join(runtimeDirectory, path.basename(localNodeDirectory)), {
        recursive: true,
        verbatimSymlinks: true,
      });
      fs.cpSync(localCaddyDirectory, path.join(runtimeDirectory, path.basename(localCaddyDirectory)), {
        recursive: true,
        verbatimSymlinks: true,
      });
      return;
    }
  }
  const nodeFilename = `node-v${nodeVersion}-darwin-arm64.tar.gz`;
  const nodeArchive = path.join(stageDirectory, nodeFilename);
  await downloadVerified(
    `https://nodejs.org/download/release/v${nodeVersion}/${nodeFilename}`,
    `https://nodejs.org/download/release/v${nodeVersion}/SHASUMS256.txt`,
    nodeFilename,
    nodeArchive,
  );
  run("tar", ["-xzf", nodeArchive, "-C", runtimeDirectory]);
  fs.rmSync(nodeArchive, { force: true });

  const caddyFilename = `caddy_${caddyVersion}_mac_arm64.tar.gz`;
  const caddyArchive = path.join(stageDirectory, caddyFilename);
  await downloadVerified(
    `https://github.com/caddyserver/caddy/releases/download/v${caddyVersion}/${caddyFilename}`,
    `https://github.com/caddyserver/caddy/releases/download/v${caddyVersion}/caddy_${caddyVersion}_checksums.txt`,
    caddyFilename,
    caddyArchive,
  );
  const caddyDirectory = path.join(runtimeDirectory, `caddy-v${caddyVersion}-darwin-arm64`);
  fs.mkdirSync(caddyDirectory, { recursive: true, mode: 0o700 });
  run("tar", ["-xzf", caddyArchive, "-C", caddyDirectory]);
  fs.chmodSync(path.join(caddyDirectory, "caddy"), 0o755);
  fs.rmSync(caddyArchive, { force: true });
}

function prepareOfflineNpmCache(stageDirectory) {
  const cacheDirectory = path.join(stageDirectory, "offline", "npm-cache");
  const localCacheDirectory = path.join(projectDirectory, "offline", "npm-cache");
  if (fs.existsSync(path.join(localCacheDirectory, "_cacache"))) {
    fs.cpSync(localCacheDirectory, cacheDirectory, {
      recursive: true,
      filter: (candidate) => path.basename(candidate) !== "_logs",
    });
    return;
  }
  const dependencyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "figma-handoff-deps-"));
  fs.mkdirSync(cacheDirectory, { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(projectDirectory, "package.json"), path.join(dependencyDirectory, "package.json"));
  fs.copyFileSync(path.join(projectDirectory, "package-lock.json"), path.join(dependencyDirectory, "package-lock.json"));
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error("请通过 npm run package:lan 执行打包。");
  run(process.execPath, [npmCli, "ci", "--cache", cacheDirectory, "--no-audit", "--no-fund"], { cwd: dependencyDirectory });
  fs.rmSync(path.join(cacheDirectory, "_logs"), { recursive: true, force: true });
  fs.rmSync(dependencyDirectory, { recursive: true, force: true });
}

function manifestEntries(rootDirectory) {
  const entries = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(candidate);
      else entries.push({
        path: path.relative(rootDirectory, candidate).split(path.sep).join("/"),
        byteSize: fs.statSync(candidate).size,
        sha256: sha256(candidate),
      });
    }
  };
  visit(rootDirectory);
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

async function writeZip(sourceDirectory, destination) {
  await fs.promises.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporaryPath = `${destination}.tmp-${process.pid}`;
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(temporaryPath, { mode: 0o600 });
    const archive = new ZipArchive({ zlib: { level: 6 } });
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(sourceDirectory, false);
    archive.finalize();
  });
  fs.renameSync(temporaryPath, destination);
}

const activePid = liveSyncPid();
const forceCodeOnly = process.argv.includes("--without-storage");
const requireFullStorage = process.argv.includes("--with-storage");
if (activePid && requireFullStorage) {
  throw new Error(`同步仍在运行（PID ${activePid}），不能生成完整缓存包。请去掉 --with-storage 或使用 --without-storage。`);
}
const storageMode = forceCodeOnly || activePid ? "code-only" : "full-cache";
if (activePid) console.log(`同步仍在运行（PID ${activePid}），本次只打包可执行项目，不复制设计缓存。`);

const databasePath = path.join(storageDirectory, "handoff.sqlite");
if (storageMode === "full-cache" && fs.existsSync(databasePath)) {
  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  database.close();
}

const stageDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "figma-handoff-lan-"));
copyProject(path.join(stageDirectory, "project"));
if (storageMode === "full-cache") copyStableStorage(path.join(stageDirectory, "storage"));
else fs.mkdirSync(path.join(stageDirectory, "storage"), { recursive: true, mode: 0o700 });
fs.cpSync(path.join(projectDirectory, "docs"), path.join(stageDirectory, "docs"), { recursive: true });
fs.copyFileSync(path.join(projectDirectory, "deploy", "CODEX-START.md"), path.join(stageDirectory, "CODEX-START.md"));
fs.copyFileSync(path.join(projectDirectory, "deploy", "install-offline.command"), path.join(stageDirectory, "install-offline.command"));
fs.chmodSync(path.join(stageDirectory, "install-offline.command"), 0o755);
fs.copyFileSync(path.join(projectDirectory, "deploy", "verify-package.mjs"), path.join(stageDirectory, "verify-package.mjs"));

await prepareRuntimes(stageDirectory);
prepareOfflineNpmCache(stageDirectory);

const localConfig = JSON.parse(fs.readFileSync(path.join(projectDirectory, "config", "local.json"), "utf8"));
const manifest = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  platform: "darwin-arm64",
  nodeVersion,
  caddyVersion,
  storageMode,
  syncCutoffDate: localConfig.syncCutoffDate ?? "2026-01-01",
  sourceMode: localConfig.sourceMode,
  files: manifestEntries(stageDirectory),
};
fs.writeFileSync(path.join(stageDirectory, "package-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

fs.mkdirSync(releasesDirectory, { recursive: true, mode: 0o700 });
const archivePath = path.join(releasesDirectory, archiveName);
await writeZip(stageDirectory, archivePath);
fs.rmSync(stageDirectory, { recursive: true, force: true });
console.log(JSON.stringify({ ok: true, archivePath, byteSize: fs.statSync(archivePath).size, sha256: sha256(archivePath) }, null, 2));
