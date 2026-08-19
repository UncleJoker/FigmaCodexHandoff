import assert from "node:assert/strict";
import test from "node:test";
import { parseFigmaSource } from "../shared/figma-source.mjs";

test("parses a Design URL copied with Figma's implementation prompt", () => {
  const source = parseFigmaSource("Implement this design from Figma. @https://www.figma.com/design/oce4pC8CFnkjFgTKEuh2Xs/Calorie?node-id=4943-9829&m=dev");
  assert.equal(source.mode, "files");
  assert.deepEqual(source.fileKeys, ["oce4pC8CFnkjFgTKEuh2Xs"]);
  assert.match(source.sourceUrl, /node-id=4943-9829/);
});

test("continues to parse Team URLs and plain Team IDs", () => {
  assert.equal(parseFigmaSource("https://www.figma.com/files/team/123456789/example").teamId, "123456789");
  assert.equal(parseFigmaSource("987654321").teamId, "987654321");
});
