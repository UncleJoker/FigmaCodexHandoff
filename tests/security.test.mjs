import assert from "node:assert/strict";
import test from "node:test";
import { createBundleSignature, verifyBundleSignature } from "../service/bundle-service.mjs";
import { matchesCidr } from "../service/server.mjs";

test("accepts only addresses inside the configured IPv4 CIDR", () => {
  assert.equal(matchesCidr("10.12.3.4", "10.0.0.0/8"), true);
  assert.equal(matchesCidr("172.31.255.9", "172.16.0.0/12"), true);
  assert.equal(matchesCidr("8.8.8.8", "10.0.0.0/8"), false);
  assert.equal(matchesCidr("not-an-ip", "10.0.0.0/8"), false);
});

test("rejects tampered and expired bundle signatures", () => {
  const bundleId = "immutable-bundle";
  const secret = "local-test-secret";
  const future = Math.floor(Date.now() / 1000) + 60;
  const signature = createBundleSignature(bundleId, future, secret);
  assert.deepEqual(verifyBundleSignature(bundleId, future, signature, secret), { valid: true, expired: false });
  assert.deepEqual(verifyBundleSignature(`${bundleId}-tampered`, future, signature, secret), { valid: false, expired: false });
  assert.deepEqual(verifyBundleSignature(bundleId, future - 120, signature, secret), { valid: false, expired: true });
});
