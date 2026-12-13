import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const env = { FIREBASE_PROJECT_ID: "ymaginity-rpg" };

test("the campaign endpoint requires Firebase authentication", async function() {
  const response = await worker.fetch(new Request("https://worker.test/api/campaign-suno", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "status", campaignId: "campaign-1" })
  }), env);

  assert.equal(response.status, 401);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await response.json(), {
    error: "Entre na sua conta para usar a integração Suno.",
    code: "unauthenticated"
  });
});

test("preflight permits the site's authenticated JSON request", async function() {
  const response = await worker.fetch(new Request("https://worker.test/api/campaign-suno", {
    method: "OPTIONS",
    headers: { origin: "https://castelodorpgma.github.io" }
  }), env);

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("access-control-allow-headers"), /Authorization/i);
});

test("unknown routes return 404", async function() {
  const response = await worker.fetch(new Request("https://worker.test/unknown"), env);

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Rota não encontrada." });
});

test("OAuth cancellation shows the provider's reason safely", async function() {
  const state = "a".repeat(43);
  const response = await worker.fetch(new Request(
    "https://worker.test/callback?state=" + state +
    "&error=access_denied&error_description=" + encodeURIComponent("Login recusado <tente novamente>")
  ), {
    SUNO_KV: {
      async get() {
        return { expiresAt: Date.now() + 60000 };
      },
      async delete() {}
    }
  });
  const html = await response.text();

  assert.equal(response.status, 400);
  assert.match(html, /Autorização Suno não concluída/);
  assert.match(html, /access_denied/);
  assert.match(html, /Login recusado &lt;tente novamente&gt;/);
});
