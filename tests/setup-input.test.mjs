import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("buffers the URL line from a multi-line Figma paste", () => {
  const pastedInput = `${[
    "Implement this design from Figma.",
    "@https://www.figma.com/design/oce4pC8CFnkjFgTKEuh2Xs/Calorie?node-id=4871-8067&m=dev",
    "2026-01-01",
    "http://192.168.1.20:8788",
  ].join("\n")}\n\n`;
  const result = spawnSync(process.execPath, ["scripts/setup.mjs"], {
    cwd: projectDirectory,
    input: pastedInput,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /公司内网 HTTPS 地址/);
  assert.doesNotMatch(result.stderr, /未识别到 Figma/);
  assert.match(result.stderr, /正式内网地址必须使用 https/);
});

test("accepts localhost HTTP and advances to the CIDR prompt", () => {
  const input = [
    "https://www.figma.com/design/oce4pC8CFnkjFgTKEuh2Xs/Calorie?node-id=4871-8067&m=dev",
    "2026-01-01",
    "http://127.0.0.1:8788",
  ].join("\n");
  const result = spawnSync(process.execPath, ["scripts/setup.mjs"], {
    cwd: projectDirectory,
    input: `${input}\n`,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /允许的公司网段/);
  assert.doesNotMatch(result.stderr, /必须使用 https/);
});
