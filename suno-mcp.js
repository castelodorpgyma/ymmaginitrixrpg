SS"use strict";

const crypto = require("node:crypto");

const oauthBaseUrl = "https://studio-api-prod.suno.com/api/v2/external/oauth";
const mcpUrl = "https://api.suno.com/mcp";
const mcpResource = "https://api.suno.com/mcp";
const scopes = ["api:v0", "generate_music", "credits:spend", "profile:read", "offline_access"];

function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier: verifier, challenge: challenge };
}

function createAuthorizationUrl(options) {
  const url = new URL(oauthBaseUrl + "/authorize/");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", options.state);
  url.searchParams.set("code_challenge", options.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", mcpResource);
  return url.toString();
}

async function readJson(response, message) {
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new Error(message + " (resposta inválida).");
  }
  if (!response.ok) {
    throw new Error(message + " (HTTP " + response.status + ").");
  }
  return payload;
}

async function registerOAuthClient(redirectUri, fetchImpl) {
  const response = await fetchImpl(oauthBaseUrl + "/register/", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "Ymmaginitrix — música da campanha",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: scopes.join(" ")
    }),
    signal: AbortSignal.timeout(15000)
  });
  const payload = await readJson(response, "O servidor Suno não registrou o cliente OAuth");
  if (!payload.client_id || typeof payload.client_id !== "string") {
    throw new Error("O servidor Suno não retornou um identificador OAuth.");
  }
  return { clientId: payload.client_id };
}

async function exchangeAuthorizationCode(options, fetchImpl) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: options.clientId,
    code: options.code,
    redirect_uri: options.redirectUri,
    code_verifier: options.verifier,
    resource: mcpResource
  });
  const response = await fetchImpl(oauthBaseUrl + "/token/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
    signal: AbortSignal.timeout(15000)
  });
  const payload = await readJson(response, "A Suno não concluiu a autorização da conta");
  if (!payload.access_token || !payload.refresh_token) {
    throw new Error("A Suno não retornou os tokens necessários para manter a conexão.");
  }
  return payload;
}

async function refreshAccessToken(options, fetchImpl) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: options.clientId,
    refresh_token: options.refreshToken,
    resource: mcpResource
  });
  const response = await fetchImpl(oauthBaseUrl + "/token/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
    signal: AbortSignal.timeout(15000)
  });
  const payload = await readJson(response, "Não foi possível renovar a conexão Suno");
  if (!payload.access_token) {
    throw new Error("A Suno não retornou um token de acesso renovado.");
  }
  return payload;
}

async function revokeRefreshToken(options, fetchImpl) {
  const body = new URLSearchParams({
    client_id: options.clientId,
    token: options.refreshToken,
    token_type_hint: "refresh_token",
    resource: mcpResource
  });
  const response = await fetchImpl(oauthBaseUrl + "/revoke_token/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    throw new Error("A Suno não confirmou a revogação da conexão (HTTP " + response.status + ").");
  }
}

async function parseMcpResponse(response) {
  const text = await response.text();
  if (!response.ok) {
    throw new Error("O servidor Suno MCP respondeu HTTP " + response.status + ".");
  }
  if (!text.trim()) return null;

  const contentType = String(response.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new Error("A resposta do Suno MCP não é JSON válido.");
    }
  }

  const messages = [];
  text.split(/\r?\n\r?\n/).forEach(function(event) {
    const data = event.split(/\r?\n/)
      .filter(function(line) { return line.slice(0, 5) === "data:"; })
      .map(function(line) { return line.slice(5).trim(); })
      .join("\n");
    if (!data || data === "[DONE]") return;
    try {
      messages.push(JSON.parse(data));
    } catch (error) {
      throw new Error("O fluxo de resposta do Suno MCP contém JSON inválido.");
    }
  });
  if (!messages.length) throw new Error("O Suno MCP não retornou uma resposta.");
  return messages[messages.length - 1];
}

async function mcpPost(options, fetchImpl) {
  const headers = {
    authorization: "Bearer " + options.accessToken,
    accept: "application/json, text/event-stream",
    "content-type": "application/json"
  };
  if (options.sessionId) headers["mcp-session-id"] = options.sessionId;
  if (options.protocolVersion) headers["mcp-protocol-version"] = options.protocolVersion;
  const response = await fetchImpl(mcpUrl, {
    method: "POST",
    headers: headers,
    body: JSON.stringify(options.message),
    signal: AbortSignal.timeout(30000)
  });
  return { response: response, message: await parseMcpResponse(response) };
}

async function listTools(accessToken, fetchImpl) {
  const initialized = await mcpPost({
    accessToken: accessToken,
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "Ymmaginitrix", version: "1.0.0" }
      }
    }
  }, fetchImpl);
  if (!initialized.message || initialized.message.error || !initialized.message.result) {
    throw new Error(initialized.message && initialized.message.error && initialized.message.error.message ||
      "Não foi possível iniciar a sessão oficial do Suno MCP.");
  }
  const protocolVersion = initialized.message.result.protocolVersion || "2025-03-26";
  const sessionId = initialized.response.headers.get("mcp-session-id") || "";
  const notification = await mcpPost({
    accessToken: accessToken,
    sessionId: sessionId,
    protocolVersion: protocolVersion,
    message: { jsonrpc: "2.0", method: "notifications/initialized" }
  }, fetchImpl);
  if (!notification.response.ok) {
    throw new Error("O Suno MCP não confirmou a inicialização da sessão.");
  }
  const listed = await mcpPost({
    accessToken: accessToken,
    sessionId: sessionId,
    protocolVersion: protocolVersion,
    message: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }
  }, fetchImpl);
  if (!listed.message || listed.message.error) {
    throw new Error(listed.message && listed.message.error && listed.message.error.message ||
      "Não foi possível consultar as ferramentas disponíveis no Suno MCP.");
  }
  const tools = listed.message.result && listed.message.result.tools;
  if (!Array.isArray(tools)) throw new Error("O Suno MCP não retornou uma lista de ferramentas.");
  return tools;
}

module.exports = {
  createAuthorizationUrl: createAuthorizationUrl,
  createPkcePair: createPkcePair,
  exchangeAuthorizationCode: exchangeAuthorizationCode,
  listTools: listTools,
  refreshAccessToken: refreshAccessToken,
  registerOAuthClient: registerOAuthClient,
  revokeRefreshToken: revokeRefreshToken
};
