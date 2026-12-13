import { importX509, jwtVerify } from "jose";

const OAUTH_BASE = "https://studio-api-prod.suno.com/api/v2/external/oauth";
const MCP_URL = "https://api.suno.com/mcp";
const MCP_RESOURCE = "https://api.suno.com/mcp";
const SCOPES = ["api:v0", "credits:spend", "profile:read", "offline_access"];
const FIREBASE_CERTS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

let firebaseCerts;
let firebaseCertsExpiresAt = 0;

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, function(character) {
    return character.charCodeAt(0);
  });
}

function base64ToBytes(value) {
  const binary = atob(String(value || "").trim());
  return Uint8Array.from(binary, function(character) {
    return character.charCodeAt(0);
  });
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function randomBase64Url(bytesLength) {
  const bytes = new Uint8Array(bytesLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function getFirebaseCerts() {
  if (firebaseCerts && firebaseCertsExpiresAt > Date.now() + 60000) return firebaseCerts;
  let response;
  try {
    response = await fetch(FIREBASE_CERTS_URL);
  } catch {
    throw Object.assign(new Error("O serviço de autenticação Firebase está indisponível."), { status: 503 });
  }
  if (!response.ok) {
    throw Object.assign(new Error("O serviço de autenticação Firebase está indisponível."), { status: 503 });
  }
  const cacheControl = response.headers.get("cache-control") || "";
  const maxAge = Number((cacheControl.match(/max-age=(\d+)/) || [])[1]) || 3600;
  firebaseCerts = await response.json();
  firebaseCertsExpiresAt = Date.now() + maxAge * 1000;
  return firebaseCerts;
}

async function verifyFirebaseToken(token, projectId) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) {
    throw Object.assign(new Error("Sessão Firebase inválida. Entre novamente no site."), { status: 401 });
  }
  let header;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0])));
  } catch {
    throw Object.assign(new Error("Sessão Firebase inválida. Entre novamente no site."), { status: 401 });
  }
  if (header.alg !== "RS256" || !header.kid) {
    throw Object.assign(new Error("Sessão Firebase inválida. Entre novamente no site."), { status: 401 });
  }
  const certs = await getFirebaseCerts();
  const certificate = certs[header.kid];
  if (!certificate) {
    throw Object.assign(new Error("Sessão Firebase inválida. Entre novamente no site."), { status: 401 });
  }
  let result;
  try {
    const key = await importX509(certificate, "RS256");
    result = await jwtVerify(token, key, {
      issuer: "https://securetoken.google.com/" + projectId,
      audience: projectId
    });
  } catch {
    throw Object.assign(new Error("Sessão Firebase expirada ou inválida. Atualize o site e entre novamente."), { status: 401 });
  }
  if (!result.payload.sub) {
    throw Object.assign(new Error("Sessão Firebase inválida. Entre novamente no site."), { status: 401 });
  }
  return result.payload;
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.ALLOWED_ORIGIN || "*";
  return {
    "Access-Control-Allow-Origin": allowed === "*" ? "*" : origin === allowed ? origin : "null",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Type": "application/json; charset=utf-8"
  };
}

function jsonResponse(request, env, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(request, env)
  });
}

function errorResponse(request, env, error, status = 400) {
  console.error("[campaignSuno]", error && error.message);
  const code = status === 401 ? "unauthenticated" :
    status === 403 ? "permission-denied" :
      status === 404 ? "not-found" :
        status === 503 ? "unavailable" :
          status >= 500 ? "internal" : "invalid-argument";
  return jsonResponse(request, env, {
    error: error && error.message ? error.message : "Não foi possível concluir a operação.",
    code: code
  }, status);
}

async function firebaseGet(env, token, path) {
  const base = env.FIREBASE_DATABASE_URL.replace(/\/$/, "");
  const url = new URL(base + "/" + path + ".json");
  url.searchParams.set("auth", token);
  const response = await fetch(url.toString());
  if (response.status === 401) {
    throw Object.assign(new Error("A sessão Firebase expirou. Atualize o site e entre novamente."), { status: 401 });
  }
  if (response.status === 403) {
    throw Object.assign(new Error("O Firebase negou o acesso aos dados necessários da campanha."), { status: 403 });
  }
  if (!response.ok) {
    throw Object.assign(new Error("O Firebase está temporariamente indisponível."), { status: 503 });
  }
  return response.json();
}

function hasId(values, uid) {
  return Array.isArray(values) && values.some(function(value) {
    return String(value) === String(uid);
  });
}

function isOwner(campaign, uid) {
  return !!(campaign && String(campaign.mestreId || "") === String(uid));
}

async function getCampaignAccess(env, token, claims, campaignId) {
  const [sharedData, profile, roleMetadata] = await Promise.all([
    firebaseGet(env, token, "sharedData"),
    firebaseGet(env, token, "users/" + encodeURIComponent(claims.sub)),
    firebaseGet(env, token, "globalCampaigns/" + encodeURIComponent(campaignId) + "/roleMetadata")
  ]);
  const campaigns = Array.isArray(sharedData && sharedData.campanhas) ? sharedData.campanhas : [];
  const campaign = campaigns.find(function(item) {
    return item && String(item.id) === campaignId;
  });
  if (!campaign) throw Object.assign(new Error("Campanha inválida."), { status: 404 });
  const username = String(profile && profile.username || claims.name || "").trim().toLowerCase();
  const banned = [].concat(
    Array.isArray(campaign.banidos) ? campaign.banidos : [],
    Array.isArray(roleMetadata && roleMetadata.banidos) ? roleMetadata.banidos : []
  );
  if (username && banned.some(function(value) {
    return String(value).trim().toLowerCase() === username;
  })) throw Object.assign(new Error("Sua conta está bloqueada nesta campanha."), { status: 403 });

  const players = Array.isArray(sharedData && sharedData.players) ? sharedData.players : [];
  const allowed = isOwner(campaign, claims.sub) ||
    hasId(campaign.coMestres, claims.sub) ||
    hasId(campaign.ajudantes, claims.sub) ||
    hasId(campaign.membros, claims.sub) ||
    hasId(roleMetadata && roleMetadata.coMestres, claims.sub) ||
    hasId(roleMetadata && roleMetadata.ajudantes, claims.sub) ||
    players.some(function(sheet) {
      return sheet && String(sheet.campanha || "") === campaignId &&
        String(sheet.ownerId || "") === String(claims.sub);
    });
  if (!allowed) throw Object.assign(new Error("Sua conta não está vinculada a esta campanha."), { status: 403 });
  return {
    campaign,
    roleMetadata: roleMetadata || {},
    username: String(profile && profile.username || claims.name || "Membro").slice(0, 80)
  };
}

function isManager(access, uid) {
  if (isOwner(access.campaign, uid)) return true;
  const campaign = access.campaign || {};
  const roles = access.roleMetadata || {};
  return hasId(campaign.coMestres, uid) ||
    hasId(campaign.ajudantes, uid) ||
    hasId(roles.coMestres, uid) ||
    hasId(roles.ajudantes, uid);
}

async function importEncryptionKey(secret) {
  const encoded = String(secret || "").trim();
  const bytes = base64ToBytes(encoded);
  if (bytes.length !== 32 || bytesToBase64(bytes) !== encoded) {
    throw new Error("A chave de criptografia do Worker não está configurada corretamente.");
  }
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptJson(value, secret) {
  const key = await importEncryptionKey(secret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, tagLength: 128 },
    key,
    new TextEncoder().encode(JSON.stringify(value))
  );
  return bytesToBase64Url(iv) + "." + bytesToBase64Url(new Uint8Array(encrypted));
}

async function decryptJson(value, secret) {
  const parts = String(value || "").split(".");
  if (parts.length !== 2) throw new Error("Dados Suno inválidos.");
  const key = await importEncryptionKey(secret);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64UrlToBytes(parts[0]), tagLength: 128 },
    key,
    base64UrlToBytes(parts[1])
  );
  return JSON.parse(new TextDecoder().decode(decrypted));
}

async function readJson(response, message) {
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(message + " (resposta inválida).");
  }
  if (!response.ok) throw new Error(message + " (HTTP " + response.status + ").");
  return payload;
}

async function registerOAuthClient(redirectUri) {
  const response = await fetch(OAUTH_BASE + "/register/", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "Ymmaginitrix — música da campanha",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPES.join(" ")
    })
  });
  const payload = await readJson(response, "O servidor Suno não registrou o cliente OAuth");
  if (!payload.client_id) throw new Error("O servidor Suno não retornou um identificador OAuth.");
  return payload.client_id;
}

async function getOAuthClient(env, redirectUri) {
  const stored = await env.SUNO_KV.get("oauth-client", "json");
  if (stored && stored.clientId && stored.redirectUri === redirectUri) return stored;
  const clientId = await registerOAuthClient(redirectUri);
  const value = { clientId, redirectUri, createdAt: Date.now() };
  await env.SUNO_KV.put("oauth-client", JSON.stringify(value));
  return value;
}

async function createAuthorizationUrl(clientId, redirectUri, state, challenge) {
  const url = new URL(OAUTH_BASE + "/authorize/");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", SCOPES.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", MCP_RESOURCE);
  return url.toString();
}

async function exchangeAuthorizationCode(options) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: options.clientId,
    code: options.code,
    redirect_uri: options.redirectUri,
    code_verifier: options.verifier,
    resource: MCP_RESOURCE
  });
  const response = await fetch(OAUTH_BASE + "/token/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString()
  });
  const payload = await readJson(response, "A Suno não concluiu a autorização da conta");
  if (!payload.access_token || !payload.refresh_token) {
    throw new Error("A Suno não retornou os tokens necessários para manter a conexão.");
  }
  return payload;
}

async function refreshAccessToken(clientId, refreshToken) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
    resource: MCP_RESOURCE
  });
  const response = await fetch(OAUTH_BASE + "/token/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString()
  });
  const payload = await readJson(response, "Não foi possível renovar a conexão Suno");
  if (!payload.access_token) throw new Error("A Suno não retornou um token de acesso renovado.");
  return payload;
}

async function revokeRefreshToken(clientId, refreshToken) {
  const body = new URLSearchParams({
    client_id: clientId,
    token: refreshToken,
    token_type_hint: "refresh_token",
    resource: MCP_RESOURCE
  });
  const response = await fetch(OAUTH_BASE + "/revoke_token/", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString()
  });
  if (!response.ok) throw new Error("A Suno não confirmou a revogação da conexão.");
}

async function parseMcpResponse(response) {
  const text = await response.text();
  if (!response.ok) throw new Error("O servidor Suno MCP respondeu HTTP " + response.status + ".");
  if (!text.trim()) return null;
  if (!String(response.headers.get("content-type") || "").includes("text/event-stream")) {
    try {
      return JSON.parse(text);
    } catch {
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
    messages.push(JSON.parse(data));
  });
  if (!messages.length) throw new Error("O Suno MCP não retornou uma resposta.");
  return messages[messages.length - 1];
}

async function mcpPost(accessToken, message, sessionId, protocolVersion) {
  const headers = {
    authorization: "Bearer " + accessToken,
    accept: "application/json, text/event-stream",
    "content-type": "application/json"
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(message)
  });
  return { response, message: await parseMcpResponse(response) };
}

async function initializeMcpSession(accessToken) {
  const initialized = await mcpPost(accessToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "Ymmaginitrix", version: "1.0.0" }
    }
  });
  if (!initialized.message || initialized.message.error || !initialized.message.result) {
    throw new Error("Não foi possível iniciar a sessão oficial do Suno MCP.");
  }
  const session = {
    protocolVersion: initialized.message.result.protocolVersion || "2025-03-26",
    sessionId: initialized.response.headers.get("mcp-session-id") || ""
  };
  const notification = await mcpPost(accessToken, {
    jsonrpc: "2.0",
    method: "notifications/initialized"
  }, session.sessionId, session.protocolVersion);
  if (!notification.response.ok) throw new Error("O Suno MCP não confirmou a inicialização.");
  return session;
}

async function listTools(accessToken) {
  const session = await initializeMcpSession(accessToken);
  const listed = await mcpPost(accessToken, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {}
  }, session.sessionId, session.protocolVersion);
  if (!listed.message || listed.message.error) throw new Error("Não foi possível consultar as ferramentas Suno.");
  const tools = listed.message.result && listed.message.result.tools;
  if (!Array.isArray(tools)) throw new Error("O Suno MCP não retornou uma lista de ferramentas.");
  return tools;
}

export function normalizeSunoToolResult(result) {
  if (!result || typeof result !== "object") return { text: String(result || "") };
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = Array.isArray(result.content) ?
    result.content.filter(function(item) { return item && typeof item.text === "string"; })
      .map(function(item) { return item.text; }).join("\n").slice(0, 20000) : "";
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return result;
}

async function callSunoTool(accessToken, toolName, argumentsValue) {
  const session = await initializeMcpSession(accessToken);
  const response = await mcpPost(accessToken, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: toolName, arguments: argumentsValue }
  }, session.sessionId, session.protocolVersion);
  if (!response.message || response.message.error) {
    const message = response.message && response.message.error && response.message.error.message;
    throw new Error(String(message || "A Suno não concluiu a operação MCP.").slice(0, 500));
  }
  const result = response.message.result;
  if (!result || result.isError) {
    const normalized = normalizeSunoToolResult(result);
    throw new Error(String(normalized.error || normalized.message || normalized.text ||
      "A Suno recusou a operação.").slice(0, 500));
  }
  return normalizeSunoToolResult(result);
}

function invalidSunoRequest(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function limitedText(value, maxLength) {
  const text = String(value || "").trim();
  if (text.length > maxLength) invalidSunoRequest("Um dos campos da música excede o limite permitido.");
  return text;
}

export function buildSunoGenerationArguments(data, idempotencyKey) {
  const mode = String(data.mode || "");
  const title = limitedText(data.title, 120);
  const situation = limitedText(data.situation, 80);
  const prompt = limitedText(data.prompt, 2500);
  const style = limitedText(data.style, 700);
  const lyrics = limitedText(data.lyrics, 4500);
  const durationText = String(data.duration || "").trim();
  const args = { idempotency_key: idempotencyKey };
  const titleText = title ? "Título desejado: " + title + ". " : "";
  const situationText = situation ? "Cena: " + situation + ". " : "";
  const duration = durationText ? Number(durationText) : 0;

  if (durationText && (!Number.isInteger(duration) || duration < 15 || duration > 360)) {
    invalidSunoRequest("A duração deve ser um número inteiro entre 15 e 360 segundos.");
  }
  if (duration) args.duration = duration;

  if (mode === "simple" || mode === "instrumental") {
    if (!prompt) invalidSunoRequest("Descreva a música que deseja criar.");
    args.description = (titleText + situationText + prompt).slice(0, 3000);
    if (mode === "instrumental") args.instrumental = true;
    if (style) args.description = (args.description + " Estilo musical: " + style).slice(0, 3000);
  } else if (mode === "custom" || mode === "acapella") {
    if (!lyrics) invalidSunoRequest("Adicione a letra para usar este modo.");
    args.lyrics = lyrics;
    args.title = title || (situation ? "Trilha — " + situation : "Trilha da campanha").slice(0, 120);
    const directions = [situation && "Cena: " + situation, prompt && "Direção: " + prompt, style]
      .filter(Boolean);
    if (mode === "acapella") directions.unshift("a cappella, solo vocals, voice only, no instruments");
    if (directions.length) args.style = directions.join(", ").slice(0, 1000);
  } else {
    invalidSunoRequest("Escolha um modo de criação válido.");
  }

  return args;
}

function findClipIds(value, output, seen) {
  if (!value || typeof value !== "object" || output.length >= 12) return;
  if (Array.isArray(value)) {
    value.forEach(function(item) { findClipIds(item, output, seen); });
    return;
  }
  Object.keys(value).forEach(function(key) {
    const item = value[key];
    if ((key === "clip_ids" || key === "audio_ids" || key === "ids") && Array.isArray(item)) {
      item.forEach(function(id) {
        const normalized = String(id || "");
        if (/^[A-Za-z0-9_-]{1,120}$/.test(normalized) && !seen.has(normalized)) {
          seen.add(normalized);
          output.push(normalized);
        }
      });
    } else if ((key === "clip_id" || key === "audio_id") && typeof item === "string" &&
        /^[A-Za-z0-9_-]{1,120}$/.test(item) && !seen.has(item)) {
      seen.add(item);
      output.push(item);
    } else if (key === "id" && typeof item === "string" &&
        (value.status || value.song_url || value.audio_url) &&
        /^[A-Za-z0-9_-]{1,120}$/.test(item) && !seen.has(item)) {
      seen.add(item);
      output.push(item);
    } else {
      findClipIds(item, output, seen);
    }
  });
}

function findAudioRecords(value, output, seen) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach(function(item) { findAudioRecords(item, output, seen); });
    return;
  }
  const id = String(value.id || value.clip_id || value.audio_id || "");
  const rawUrl = value.song_url || value.audio_url || value.audioUrl || value.stream_url || "";
  if (id && /^[A-Za-z0-9_-]{1,120}$/.test(id) && (rawUrl || value.status) && !seen.has(id)) {
    seen.add(id);
    let audioUrl = "";
    try {
      const parsed = new URL(String(rawUrl));
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password) audioUrl = parsed.toString();
    } catch {}
    output.push({
      id,
      title: String(value.title || value.name || "Música Suno").trim().slice(0, 256),
      status: String(value.status || "processing").trim().slice(0, 40),
      audioUrl,
      imageUrl: String(value.image_url || value.imageUrl || "").slice(0, 2000)
    });
  }
  Object.keys(value).forEach(function(key) {
    if (key !== "content" && key !== "text") findAudioRecords(value[key], output, seen);
  });
}

function generationJobKey(campaignId, uid, requestId) {
  return "generation:" + campaignId + ":" + uid + ":" + requestId;
}

function campaignMusicKey(campaignId, clipId) {
  return "campaign-music:" + campaignId + ":" + clipId;
}

async function listCampaignMusic(env, campaignId) {
  const listed = await env.SUNO_KV.list({ prefix: "campaign-music:" + campaignId + ":", limit: 100 });
  const songs = [];
  for (const item of listed.keys) {
    const song = await env.SUNO_KV.get(item.name, "json");
    if (song && song.id && song.audioUrl) songs.push(song);
  }
  songs.sort(function(a, b) { return Number(b.createdAt || 0) - Number(a.createdAt || 0); });
  return songs;
}

async function saveCampaignMusic(env, campaignId, uid, username, job, tracks) {
  const saved = [];
  for (const track of tracks) {
    if (!track.audioUrl) continue;
    const key = campaignMusicKey(campaignId, track.id);
    const previous = await env.SUNO_KV.get(key, "json");
    const song = {
      id: track.id,
      title: track.title,
      status: track.status,
      audioUrl: track.audioUrl,
      imageUrl: track.imageUrl,
      situation: job.situation || "",
      mode: job.mode || "",
      createdBy: previous && previous.createdBy || uid,
      createdByName: previous && previous.createdByName || username,
      createdAt: previous && previous.createdAt || Date.now()
    };
    await env.SUNO_KV.put(key, JSON.stringify(song));
    saved.push(song);
  }
  return saved;
}

async function generationRequestHash(args) {
  const canonical = Object.assign({}, args);
  delete canonical.idempotency_key;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical)));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function getConnectedSunoAccount(env, campaignId, auth, redirectUri) {
  const client = await getOAuthClient(env, redirectUri);
  const connected = await loadAccount(env, campaignId, auth.claims.sub, client);
  return { client, connected };
}

async function startSunoGeneration(env, campaignId, auth, data, redirectUri) {
  if (data.confirmCredits !== true) {
    invalidSunoRequest("Confirme que esta solicitação pode usar créditos da sua conta Suno.");
  }
  const requestId = String(data.requestId || "");
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) invalidSunoRequest("Identificador de geração inválido.");
  const argsWithoutKey = buildSunoGenerationArguments(data, "placeholder");
  const requestHash = await generationRequestHash(argsWithoutKey);
  const key = generationJobKey(campaignId, auth.claims.sub, requestId);
  let job = await env.SUNO_KV.get(key, "json");
  if (job && job.requestHash !== requestHash) {
    throw Object.assign(new Error("Esta solicitação já foi usada para outra música. Inicie uma nova geração."), { status: 409 });
  }
  if (job && (job.status === "processing" || job.status === "ready" || job.status === "unknown")) {
    return { requestId, status: job.status, clipIds: job.clipIds || [], tracks: job.tracks || [] };
  }

  const account = await getConnectedSunoAccount(env, campaignId, auth, redirectUri);
  if (!job) {
    job = {
      requestHash,
      idempotencyKey: randomBase64Url(24),
      status: "creating",
      clipIds: [],
      tracks: [],
      situation: limitedText(data.situation, 80),
      mode: String(data.mode || ""),
      createdAt: Date.now()
    };
    await env.SUNO_KV.put(key, JSON.stringify(job), { expirationTtl: 172800 });
  }
  const tools = await listTools(account.connected.tokens.access_token);
  if (!tools.some(function(tool) { return tool && tool.name === "audio-create"; })) {
    throw new Error("Sua conexão Suno não oferece a ferramenta oficial audio-create.");
  }
  const args = buildSunoGenerationArguments(data, job.idempotencyKey);
  const result = await callSunoTool(account.connected.tokens.access_token, "audio-create", args);
  const clipIds = [];
  findClipIds(result, clipIds, new Set());
  if (!clipIds.length) {
    job.status = "unknown";
    await env.SUNO_KV.put(key, JSON.stringify(job), { expirationTtl: 172800 });
    throw new Error("A Suno aceitou a chamada, mas não retornou os IDs das músicas. Não envie outra geração ainda; atualize o status para evitar cobrança duplicada.");
  }
  job.status = "processing";
  job.clipIds = clipIds;
  job.submittedAt = Date.now();
  await env.SUNO_KV.put(key, JSON.stringify(job), { expirationTtl: 172800 });
  return { requestId, status: job.status, clipIds };
}

async function checkSunoGeneration(env, campaignId, auth, data, redirectUri, access) {
  const requestId = String(data.requestId || "");
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) invalidSunoRequest("Identificador de geração inválido.");
  const key = generationJobKey(campaignId, auth.claims.sub, requestId);
  const job = await env.SUNO_KV.get(key, "json");
  if (!job) throw Object.assign(new Error("Esta geração não foi encontrada. Atualize a página e confira a biblioteca da campanha."), { status: 404 });
  if (job.status === "ready") {
    return { requestId, status: "ready", clipIds: job.clipIds || [], tracks: job.tracks || [] };
  }
  if (!Array.isArray(job.clipIds) || !job.clipIds.length) {
    return { requestId, status: job.status || "processing", clipIds: [], tracks: job.tracks || [] };
  }

  const account = await getConnectedSunoAccount(env, campaignId, auth, redirectUri);
  const tools = await listTools(account.connected.tokens.access_token);
  const names = new Set(tools.map(function(tool) { return tool && tool.name; }));
  let result;
  if (names.has("audio-wait")) {
    result = await callSunoTool(account.connected.tokens.access_token, "audio-wait", {
      ids: job.clipIds,
      until: "playable"
    });
  } else if (names.has("audio-retrieve")) {
    const responses = [];
    for (const id of job.clipIds) {
      responses.push(await callSunoTool(account.connected.tokens.access_token, "audio-retrieve", { id }));
    }
    result = { clips: responses };
  } else {
    throw new Error("A Suno não disponibilizou audio-wait nem audio-retrieve para acompanhar a geração.");
  }

  const tracks = [];
  findAudioRecords(result, tracks, new Set());
  const saved = await saveCampaignMusic(env, campaignId, auth.claims.sub, access.username, job, tracks);
  job.tracks = tracks;
  job.status = saved.length >= job.clipIds.length ? "ready" : "processing";
  job.checkedAt = Date.now();
  await env.SUNO_KV.put(key, JSON.stringify(job), { expirationTtl: 172800 });
  return { requestId, status: job.status, clipIds: job.clipIds, tracks };
}

function accountKey(campaignId, uid) {
  return "account:" + campaignId + ":" + uid;
}

async function loadAccount(env, campaignId, uid, client) {
  const account = await env.SUNO_KV.get(accountKey(campaignId, uid), "json");
  if (!account) throw Object.assign(new Error("Esta pessoa ainda não conectou uma conta Suno."), { status: 404 });
  let tokens = await decryptJson(account.encryptedTokens, env.SUNO_ENCRYPTION_KEY);
  if (Number(account.tokenExpiresAt || 0) <= Date.now() + 60000) {
    if (!tokens.refresh_token) throw new Error("A autorização Suno expirou. Conecte a conta novamente.");
    const refreshed = await refreshAccessToken(client.clientId, tokens.refresh_token);
    tokens = Object.assign({}, tokens, refreshed, {
      refresh_token: refreshed.refresh_token || tokens.refresh_token
    });
    account.encryptedTokens = await encryptJson(tokens, env.SUNO_ENCRYPTION_KEY);
    account.tokenExpiresAt = Date.now() + Math.max(60, Number(refreshed.expires_in) || 3600) * 1000;
    await env.SUNO_KV.put(accountKey(campaignId, uid), JSON.stringify(account));
  }
  return { account, tokens };
}

async function authenticate(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) throw Object.assign(new Error("Entre na sua conta para usar a integração Suno."), { status: 401 });
  const claims = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID);
  if (claims.firebase && claims.firebase.sign_in_provider === "anonymous") {
    throw Object.assign(new Error("Entre com uma conta registrada para usar a integração Suno."), { status: 401 });
  }
  return { token, claims };
}

function requireCampaignId(value) {
  const campaignId = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(campaignId)) throw new Error("Campanha inválida.");
  return campaignId;
}

async function listAccounts(env, campaignId) {
  const listed = await env.SUNO_KV.list({ prefix: "account:" + campaignId + ":" });
  const accounts = [];
  for (const item of listed.keys) {
    const account = await env.SUNO_KV.get(item.name, "json");
    if (account && account.connectionId) accounts.push(account);
  }
  return accounts;
}

async function handleApi(request, env) {
  const auth = await authenticate(request, env);
  const data = await request.json();
  const campaignId = requireCampaignId(data.campaignId);
  const action = String(data.action || "");
  const access = await getCampaignAccess(env, auth.token, auth.claims, campaignId);
  const manager = isManager(access, auth.claims.sub);

  if (action === "status") {
    const accounts = await listAccounts(env, campaignId);
    return {
      connectedCount: accounts.length,
      canConnect: manager,
      accounts: accounts.map(function(account) {
        const item = {
          displayName: account.connectedByName,
          connectedAt: account.connectedAt,
          isMine: account.connectedBy === auth.claims.sub,
          toolCount: Array.isArray(account.availableTools) ? account.availableTools.length : 0
        };
        if (manager) {
          item.id = account.connectionId;
          item.canDisconnect = account.connectedBy === auth.claims.sub || isOwner(access.campaign, auth.claims.sub);
        }
        return item;
      })
    };
  }

  if (action === "music-list") {
    return { songs: await listCampaignMusic(env, campaignId) };
  }

  if (!manager) throw Object.assign(new Error("Somente o dono, os subdonos ou os ajudantes podem gerenciar a Suno."), { status: 403 });
  const redirectUri = new URL("/callback", request.url).toString();

  if (action === "generate") {
    return startSunoGeneration(env, campaignId, auth, data, redirectUri);
  }

  if (action === "generation-status") {
    return checkSunoGeneration(env, campaignId, auth, data, redirectUri, access);
  }

  if (action === "usage") {
    const account = await getConnectedSunoAccount(env, campaignId, auth, redirectUri);
    const tools = await listTools(account.connected.tokens.access_token);
    if (!tools.some(function(tool) { return tool && tool.name === "account-usage"; })) {
      throw new Error("Sua conexão Suno não oferece a consulta oficial de uso e créditos.");
    }
    return { usage: await callSunoTool(account.connected.tokens.access_token, "account-usage", {}) };
  }

  if (action === "music-remove") {
    const clipId = String(data.clipId || "");
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(clipId)) invalidSunoRequest("Faixa da campanha inválida.");
    const key = campaignMusicKey(campaignId, clipId);
    const existing = await env.SUNO_KV.get(key, "json");
    if (!existing) throw Object.assign(new Error("Essa faixa não está na biblioteca da campanha."), { status: 404 });
    await env.SUNO_KV.delete(key);
    return { ok: true };
  }

  if (action === "connect") {
    const client = await getOAuthClient(env, redirectUri);
    const verifier = randomBase64Url(32);
    const challenge = await sha256Base64Url(verifier);
    const state = randomBase64Url(32);
    await env.SUNO_KV.put("pending:" + state, JSON.stringify({
      campaignId,
      uid: auth.claims.sub,
      username: access.username,
      clientId: client.clientId,
      redirectUri,
      verifier,
      expiresAt: Date.now() + 10 * 60 * 1000
    }), { expirationTtl: 600 });
    return {
      authorizationUrl: await createAuthorizationUrl(client.clientId, redirectUri, state, challenge),
      expiresInSeconds: 600
    };
  }

  if (action === "inspect") {
    const client = await getOAuthClient(env, redirectUri);
    const connected = await loadAccount(env, campaignId, auth.claims.sub, client);
    const tools = await listTools(connected.tokens.access_token);
    const availableTools = tools.slice(0, 40).map(function(tool) {
      const schema = tool && tool.inputSchema || {};
      const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
      return {
        name: String(tool.name || "").slice(0, 100),
        description: String(tool.description || "").slice(0, 500),
        fields: Object.keys(properties).slice(0, 40),
        required: Array.isArray(schema.required) ? schema.required.map(String).slice(0, 40) : []
      };
    });
    connected.account.availableTools = availableTools;
    connected.account.toolsCheckedAt = Date.now();
    await env.SUNO_KV.put(accountKey(campaignId, auth.claims.sub), JSON.stringify(connected.account));
    return { tools: availableTools };
  }

  if (action === "disconnect") {
    const connectionId = String(data.connectionId || "");
    if (!/^[A-Za-z0-9_-]{12,24}$/.test(connectionId)) throw new Error("Conexão Suno inválida.");
    const accounts = await listAccounts(env, campaignId);
    const account = accounts.find(function(item) {
      return item.connectionId === connectionId;
    });
    if (!account) throw Object.assign(new Error("Essa conta Suno não está conectada."), { status: 404 });
    if (account.connectedBy !== auth.claims.sub && !isOwner(access.campaign, auth.claims.sub)) {
      throw Object.assign(new Error("Você só pode desconectar sua própria conta Suno."), { status: 403 });
    }
    const tokens = await decryptJson(account.encryptedTokens, env.SUNO_ENCRYPTION_KEY);
    const client = await getOAuthClient(env, redirectUri);
    await revokeRefreshToken(client.clientId, tokens.refresh_token);
    await env.SUNO_KV.delete(accountKey(campaignId, account.connectedBy));
    return { ok: true };
  }

  throw new Error("Ação da integração Suno inválida.");
}

function callbackPage(status, title, detail) {
  const escape = function(value) {
    return String(value).replace(/[&<>"']/g, function(character) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character];
    });
  };
  return new Response("<!doctype html><html lang=\"pt-BR\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>" +
    escape(title) + "</title><body style=\"font:16px system-ui;background:#111;color:#eee;padding:32px\"><h1>" +
    escape(title) + "</h1><p>" + escape(detail) + "</p><p>Volte para a aba do Ymmaginitrix.</p></body></html>", {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
  });
}

async function handleCallback(request, env) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(state)) {
    return callbackPage(400, "Conexão Suno inválida", "Não foi possível validar esta autorização.");
  }
  const pending = await env.SUNO_KV.get("pending:" + state, "json");
  await env.SUNO_KV.delete("pending:" + state);
  if (!pending || Number(pending.expiresAt) <= Date.now()) {
    return callbackPage(400, "Conexão Suno expirada", "Inicie a conexão novamente pelo site.");
  }
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const errorCode = oauthError.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80) || "unknown";
    const description = String(url.searchParams.get("error_description") || "")
      .replace(/[\r\n]/g, " ")
      .slice(0, 300);
    console.warn("[campaignSuno callback] Suno OAuth declined authorization:", errorCode);
    const detail = description ?
      "A Suno recusou a autorização (" + errorCode + "): " + description :
      "A Suno recusou a autorização (" + errorCode + "). Se sua conta Suno usa Google, selecione essa opção na tela da própria Suno e aprove o acesso.";
    return callbackPage(400, "Autorização Suno não concluída", detail);
  }
  const code = url.searchParams.get("code") || "";
  if (!code) {
    return callbackPage(400, "Autorização Suno incompleta", "A Suno não retornou o código de autorização.");
  }
  try {
    const tokens = await exchangeAuthorizationCode({
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      code,
      verifier: pending.verifier
    });
    const account = {
      connectionId: randomBase64Url(12),
      connectedBy: pending.uid,
      connectedByName: pending.username,
      connectedAt: Date.now(),
      tokenExpiresAt: Date.now() + Math.max(60, Number(tokens.expires_in) || 3600) * 1000,
      encryptedTokens: await encryptJson(tokens, env.SUNO_ENCRYPTION_KEY),
      availableTools: [],
      toolsCheckedAt: 0
    };
    await env.SUNO_KV.put(accountKey(pending.campaignId, pending.uid), JSON.stringify(account));
    return callbackPage(200, "Conta Suno conectada", "Sua conta foi vinculada à campanha.");
  } catch (error) {
    console.error("[campaignSuno callback]", error && error.message);
    return callbackPage(500, "Não foi possível conectar a conta Suno", "Tente novamente pelo formulário da campanha.");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    try {
      if (url.pathname === "/callback" && request.method === "GET") {
        return handleCallback(request, env);
      }
      if (url.pathname === "/api/campaign-suno" && request.method === "POST") {
        return jsonResponse(request, env, await handleApi(request, env));
      }
      return jsonResponse(request, env, { error: "Rota não encontrada." }, 404);
    } catch (error) {
      return errorResponse(request, env, error, error.status || 500);
    }
  }
};
