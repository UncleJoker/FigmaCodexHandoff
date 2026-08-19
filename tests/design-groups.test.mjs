import assert from "node:assert/strict";
import test from "node:test";
import { designGroupTestHelpers } from "../service/design-groups.mjs";

function flowScreen(id, x, y) {
  return { screen_id: id, canvas_x: x, canvas_y: y, width: 390, height: 844, name: id };
}

test("combines aligned light and dark rows into one variant flow", () => {
  const screens = [];
  for (let step = 0; step < 8; step += 1) {
    screens.push(flowScreen(`dark-${step}`, step * 430, 0));
    screens.push(flowScreen(`light-${step}`, step * 430, 930));
  }
  const rows = designGroupTestHelpers.buildRows(screens);
  const groups = designGroupTestHelpers.combineVariantRows(designGroupTestHelpers.splitWideRows(rows));
  assert.equal(rows.length, 2);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 16);
});

test("splits unrelated flows separated by a large canvas gap", () => {
  const row = [flowScreen("a", 0, 0), flowScreen("b", 430, 0), flowScreen("c", 2500, 0)];
  const segments = designGroupTestHelpers.splitWideRows([row]);
  assert.equal(segments.length, 2);
  assert.deepEqual(segments.map((segment) => segment.map((screen) => screen.screen_id)), [["a", "b"], ["c"]]);
});
