import assert from "node:assert/strict";
import test from "node:test";
import { buildScreenContext, discoverFileScreens } from "../service/normalizer.mjs";

const page = {
  id: "0:1",
  name: "Checkout",
  type: "CANVAS",
  children: [
    {
      id: "1:1",
      name: "Purchase",
      type: "SECTION",
      children: [{
        id: "2:1",
        name: "Paywall",
        type: "FRAME",
        absoluteBoundingBox: { x: 100, y: 200, width: 390, height: 844 },
        children: [{ id: "2:2", name: "Hidden note", type: "TEXT", visible: false, characters: "Internal" }],
      }],
    },
    {
      id: "3:1",
      name: "Primary button",
      type: "COMPONENT",
      absoluteBoundingBox: { x: 0, y: 0, width: 120, height: 48 },
      children: [],
    },
  ],
};

const filePayload = {
  name: "Payments",
  version: "42",
  lastModified: "2026-08-11T00:00:00Z",
  document: { children: [page] },
  components: {},
  componentSets: {},
};

test("discovers top-level section frames and separates components", () => {
  const discovered = discoverFileScreens(filePayload);
  assert.deepEqual(discovered.screens.map(({ node }) => node.id), ["2:1"]);
  assert.deepEqual(discovered.componentNodes.map(({ node }) => node.id), ["3:1"]);
  assert.deepEqual(discovered.screens[0].sectionPath, ["Purchase"]);
  assert.deepEqual(discovered.screens[0].sectionIds, ["1:1"]);
  assert.equal(discovered.screens[0].sectionId, "1:1");
  assert.deepEqual(discovered.pages, [{ id: "0:1", name: "Checkout", sortOrder: 0 }]);
});

test("keeps hidden nodes and produces a stable element hash", () => {
  const input = { fileKey: "abc", filePayload, page, sectionPath: ["Purchase"], sectionId: "1:1", node: page.children[0].children[0] };
  const first = buildScreenContext(input);
  const second = buildScreenContext(input);
  assert.equal(first.nodeHash, second.nodeHash);
  assert.equal(first.context.elements[0].children[0].visible, false);
  assert.equal(first.context.canvas.relativeX, 0);
  assert.equal(first.context.sectionId, "1:1");
  assert.match(first.context.file.sourceUrl, /node-id=2-1/);
});

test("preserves the Figma canvas order for page navigation", () => {
  const secondPage = { id: "0:2", name: "Archive", type: "CANVAS", children: [] };
  const discovered = discoverFileScreens({ ...filePayload, document: { children: [page, secondPage] } });
  assert.deepEqual(discovered.pages, [
    { id: "0:1", name: "Checkout", sortOrder: 0 },
    { id: "0:2", name: "Archive", sortOrder: 1 },
  ]);
});
