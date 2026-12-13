"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  createAuthorizationUrl,
  createPkcePair,
  listTools,
  registerOAuthClient
} = require("../lib/suno-mcp");

test("Suno OAuth uses PKCE and requests only music and credit scopes", function() {
  const pair = createPkcePair();
  const expected = crypto.createHash("sha256").update(pair.verifier).digest("base64url");
  assert.equal(pair.challenge, expected);

  const url = new URL(createAuthorizationUrl({
    clientId: "test-client",
    redirectUri: "https://example.test/callback",
    state: "random-state",
    challenge: pair.challenge
  }));
  assert.equal(url.searchParams.get("client_id"), "test-client");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("state"), "random-state");
  assert.equal(url.searchParams.get("resource"), "https://api.suno.com/mcp");
  assert.match(url.searchParams.get("scope"), /generate_music/);
  assert.match(url.searchParams.get("scope"), /credits:spend/);
});

test("Suno OAuth client registration uses the campaign callback and public PKCE client", async function() {
  let received;
  const client = await registerOAuthClient("https://example.test/callback", async function(url, options) {
    received = { url: url, body: JSON.parse(options.body), headers: options.headers };
    return new Response(JSON.stringify({ client_id: "suno-client" }), {
      status: 201,
      headers: { "content-type": "application/json" }
    });
  });

  assert.equal(client.clientId, "suno-client");
  assert.equal(received.body.redirect_uris[0], "https://example.test/callback");
  assert.equal(received.body.token_endpoint_auth_method, "none");
  assert.deepEqual(received.body.grant_types, ["authorization_code", "refresh_token"]);
});

test("Suno MCP initializes a session and parses tools from an event stream", async function() {
  const requests = [];
  const tools = [{ name: "generate_music", description: "Generate a track", inputSchema: { type: "object" } }];
  const fetchImpl = async function(url, options) {
    requests.push({ url: url, options: options, message: JSON.parse(options.body) });
    if (requests.length === 1) {
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "Suno" } }
      }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "test-session" }
      });
    }
    if (requests.length === 2) return new Response("", { status: 202 });
    return new Response("event: message\ndata: " + JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: tools }
    }) + "\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    });
  };

  assert.deepEqual(await listTools("access-token", fetchImpl), tools);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].message.method, "initialize");
  assert.equal(requests[1].message.method, "notifications/initialized");
  assert.equal(requests[2].message.method, "tools/list");
  assert.equal(requests[2].options.headers["mcp-session-id"], "test-session");
  assert.equal(requests[2].options.headers.authorization, "Bearer access-token");
});
