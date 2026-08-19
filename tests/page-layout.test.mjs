import assert from "node:assert/strict";
import test from "node:test";
import { pageFolderName } from "../service/storage-layout.mjs";

test("builds readable page folders with collision-safe page ids", () => {
  assert.equal(pageFolderName("海外版UI", "4330:2499"), "海外版UI--4330-2499");
  assert.notEqual(pageFolderName("重复名称", "1:1"), pageFolderName("重复名称", "2:2"));
  assert.equal(pageFolderName("设计/交付", "3:4"), "设计-交付--3-4");
});
