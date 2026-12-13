"suse strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  decryptApiKey,
  encryptApiKey,
  isQuotaExceeded,
  maxCampaignKeys,
  orderKeysForFallback,
  parseEncryptionKey
} = require("../lib/campaign-keyring");

test("campaign Gemini keys are encrypted and can be decrypted by the server", function() {
  const encryptionKey = crypto.randomBytes(32);
  const apiKey = "sample-gemini-api-key-not-a-real-credential";
  const encrypted = encryptApiKey(apiKey, encryptionKey);

  assert.equal(decryptApiKey(encrypted, encryptionKey), apiKey);
  assert.equal(JSON.stringify(encrypted).includes(apiKey), false);
  assert.throws(function() {
    decryptApiKey(encrypted, crypto.randomBytes(32));
  });
});

test("the encryption secret must decode to exactly 32 bytes", function() {
  assert.equal(parseEncryptionKey(crypto.randomBytes(32).toString("base64")).length, 32);
  assert.throws(function() { parseEncryptionKey("invalid"); });
});

test("campaign key rotation starts with the active key and wraps in order", function() {
  const records = [
    { id: "key-a", createdAt: 10 },
    { id: "key-b", createdAt: 20 },
    { id: "key-c", createdAt: 30 }
  ];

  assert.deepEqual(orderKeysForFallback(records, "key-b").map(function(item) { return item.id; }), [
    "key-b", "key-c", "key-a"
  ]);
  assert.equal(maxCampaignKeys, 5);
});

test("quota exhaustion is detected without treating other provider errors as quota", function() {
  assert.equal(isQuotaExceeded(429, {}), true);
  assert.equal(isQuotaExceeded(403, { error: { status: "RESOURCE_EXHAUSTED" } }), true);
  assert.equal(isQuotaExceeded(403, { error: { status: "PERMISSION_DENIED" } }), false);
});
