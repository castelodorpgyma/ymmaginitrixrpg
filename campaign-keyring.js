só "use strict";

const crypto = require("node:crypto");

const maxCampaignKeys = 5;

function parseEncryptionKey(value) {
  const encoded = String(value || "").trim();
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) {
    throw new Error("Campaign key encryption secret must be a 32-byte base64 value.");
  }
  return key;
}

function encryptApiKey(apiKey, encryptionKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(apiKey, "utf8"),
    cipher.final()
  ]);
  return {
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64")
  };
}

function decryptApiKey(record, encryptionKey) {
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    encryptionKey,
    Buffer.from(record.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(record.authTag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(record.ciphertext, "base64")),
    decipher.final()
  ]).toString("utf8");
}

function orderKeysForFallback(records, activeKeyId) {
  const sorted = records.slice().sort(function(left, right) {
    const timeDifference = Number(left.createdAt || 0) - Number(right.createdAt || 0);
    return timeDifference || String(left.id).localeCompare(String(right.id));
  });
  const activeIndex = sorted.findIndex(function(record) {
    return record.id === activeKeyId;
  });
  if (activeIndex <= 0) return sorted;
  return sorted.slice(activeIndex).concat(sorted.slice(0, activeIndex));
}

function isQuotaExceeded(httpStatus, payload) {
  return httpStatus === 429 ||
    !!(payload && payload.error && payload.error.status === "RESOURCE_EXHAUSTED");
}

module.exports = {
  decryptApiKey: decryptApiKey,
  encryptApiKey: encryptApiKey,
  isQuotaExceeded: isQuotaExceeded,
  maxCampaignKeys: maxCampaignKeys,
  orderKeysForFallback: orderKeysForFallback,
  parseEncryptionKey: parseEncryptionKey
};
