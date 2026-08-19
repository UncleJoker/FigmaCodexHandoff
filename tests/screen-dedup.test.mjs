import assert from "node:assert/strict";
import test from "node:test";
import { deduplicateVisualScreens } from "../service/screen-dedup.mjs";

test("hides identical previews only inside the same Figma Page", () => {
  const screens = [
    { screen_id: "ready", file_key: "file", page_id: "page-a", preview_hash: "same" },
    { screen_id: "copy", file_key: "file", page_id: "page-a", preview_hash: "same" },
    { screen_id: "other-page", file_key: "file", page_id: "page-b", preview_hash: "same" },
    { screen_id: "legacy-a", file_key: "file", page_id: "page-a", preview_hash: null },
    { screen_id: "legacy-b", file_key: "file", page_id: "page-a", preview_hash: null },
  ];
  assert.deepEqual(
    deduplicateVisualScreens(screens).map((screen) => screen.screen_id),
    ["ready", "other-page", "legacy-a", "legacy-b"],
  );
});
