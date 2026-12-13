"use strict";

const { getApps, initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret, defineString } = require("firebase-functions/params");
const { campaignAccess, isCampaignOwner } = require("./lib/campaign-access");
const { findExistingTopicId, parseAiResponse } = require("./lib/campaign-ai-topics");
const {
  decryptApiKey,
  encryptApiKey,
  isQuotaExceeded,
  maxCampaignKeys,
  orderKeysForFallback,
  parseEncryptionKey
} = require("./lib/campaign-keyring");

if (!getApps().length) {
  initializeApp({ databaseURL: "https://ymaginity-rpg-default-rtdb.firebaseio.com" });
}

const keyEncryptionSecret = defineSecret("CAMPAIGN_KEYS_ENCRYPTION_KEY");
const modelName = defineString("GEMINI_MODEL", { default: "gemini-4-hydrogen" });
const database = getDatabase();
const membershipTtlMs = 10 * 60 * 1000;
const dailyRequestLimit = 25;
const dailyCampaignRequestLimit = 100;

function requireCampaignId(value) {
  const campaignId = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(campaignId)) {
    throw new HttpsError("invalid-argument", "Campanha inválida.");
  }
  return campaignId;
}

async function getCampaignAccess(uid, campaignId, authName) {
  const results = await Promise.all([
    database.ref("sharedData").get(),
    database.ref("users/" + uid).get(),
    database.ref("globalCampaigns/" + campaignId + "/roleMetadata").get()
  ]);
  const sharedData = results[0].val() || {};
  const profile = results[1].val() || {};
  const username = String(profile.username || authName || "");
  const roleMetadata = results[2].val() || {};
  const result = campaignAccess({
    uid: uid,
    username: username,
    campaignId: campaignId,
    sharedData: sharedData,
    roleMetadata: roleMetadata
  });
  if (!result.allowed) {
    throw new HttpsError("permission-denied", "Sua conta não está vinculada a esta campanha.");
  }
  return { campaign: result.campaign, username: username };
}

async function assertCampaignOwner(uid, campaignId, authName) {
  const access = await getCampaignAccess(uid, campaignId, authName);
  if (!isCampaignOwner(access.campaign, uid)) {
    throw new HttpsError("permission-denied", "Somente o mestre dono da campanha pode gerenciar as chaves da IA.");
  }
  return access;
}

function campaignKeysRef(campaignId) {
  return database.ref("campaignAiSecrets/" + campaignId + "/keys");
}

function requireEncryptionKey() {
  try {
    return parseEncryptionKey(keyEncryptionSecret.value());
  } catch (error) {
    console.error("[campaignAi] Campaign key encryption secret is missing or invalid.");
    throw new HttpsError("failed-precondition", "A proteção das chaves ainda não foi configurada pelo administrador do site.");
  }
}

async function getCampaignKeyRecords(campaignId) {
  const [keysSnapshot, activeSnapshot] = await Promise.all([
    campaignKeysRef(campaignId).get(),
    database.ref("campaignAiSecrets/" + campaignId + "/activeKeyId").get()
  ]);
  const records = [];
  keysSnapshot.forEach(function(child) {
    const value = child.val() || {};
    records.push({
      id: child.key,
      iv: String(value.iv || ""),
      authTag: String(value.authTag || ""),
      ciphertext: String(value.ciphertext || ""),
      label: String(value.label || "Chave Gemini").slice(0, 40),
      lastFour: String(value.lastFour || "").slice(-4),
      createdAt: Number(value.createdAt) || 0
    });
  });
  return {
    records: records,
    activeKeyId: String(activeSnapshot.val() || "")
  };
}

async function assertCachedMember(uid, campaignId) {
  const snapshot = await database.ref("campaignAiMembers/" + campaignId + "/" + uid).get();
  const member = snapshot.val();
  const expiresAt = Number(member && member.expiresAt);
  if (!member || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new HttpsError("permission-denied", "Atualize o acesso ao chat da campanha.");
  }
}

async function consumeDailyRequest(uid, campaignId) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const userRef = database.ref("campaignAiLimits/" + campaignId + "/users/" + uid + "/" + day);
  const campaignRef = database.ref("campaignAiLimits/" + campaignId + "/campaign/" + day);
  const [userResult, campaignResult] = await Promise.all([
    userRef.transaction(function(current) {
      const count = Number(current || 0);
      return count >= dailyRequestLimit ? undefined : count + 1;
    }),
    campaignRef.transaction(function(current) {
      const count = Number(current || 0);
      return count >= dailyCampaignRequestLimit ? undefined : count + 1;
    })
  ]);
  if (!userResult.committed) {
    throw new HttpsError("resource-exhausted", "Limite diário de perguntas atingido para esta conta.");
  }
  if (!campaignResult.committed) {
    throw new HttpsError("resource-exhausted", "Limite diário de perguntas atingido para esta campanha.");
  }
}

async function loadCampaignKeyring(campaignId) {
  const stored = await getCampaignKeyRecords(campaignId);
  if (!stored.records.length) {
    throw new HttpsError("failed-precondition", "O mestre da campanha precisa cadastrar uma chave Gemini antes de usar a IA.");
  }
  return {
    activeKeyId: stored.activeKeyId,
    encryptionKey: requireEncryptionKey(),
    records: orderKeysForFallback(stored.records, stored.activeKeyId)
  };
}

async function generateAnswer(campaign, history, prompt, campaignId, keyring, topics) {
  const contents = history.map(function(message) {
    return {
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: String(message.text || "").slice(0, 4000) }]
    };
  });
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const systemInstruction = [
    "Você é a IA geral de uma campanha de RPG. Esta conversa é compartilhada com todos os participantes.",
    "Responda em português, seja útil e direto. Não afirme que consegue ver conversas privadas ou dados fora das mensagens compartilhadas.",
    "Sobre regras específicas de um sistema autoral, admita quando não souber em vez de inventar.",
    "Nome da campanha: " + String(campaign.nome || "Campanha"),
    "Além da resposta, atualize o índice de tópicos: reutilize exatamente o título de um tópico existente quando a pergunta continuar aquele assunto; caso contrário, crie um título curto. O resumo deve registrar o assunto e as conclusões úteis até este momento.",
    "Tópicos existentes (os mais recentes primeiro): " + JSON.stringify(topics)
  ].join(" ");

  const activeKeyRef = database.ref("campaignAiSecrets/" + campaignId + "/activeKeyId");
  for (let index = 0; index < keyring.records.length; index += 1) {
    const keyRecord = keyring.records[index];
    let secret;
    try {
      secret = decryptApiKey(keyRecord, keyring.encryptionKey);
    } catch (error) {
      console.error("[campaignAi] A stored campaign key could not be decrypted.");
      throw new HttpsError("failed-precondition", "Uma chave da campanha não pôde ser lida. O administrador do site precisa verificar a proteção das chaves.");
    }

    let response;
    try {
      response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" +
          encodeURIComponent(modelName.value()) + ":generateContent",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": secret },
          signal: AbortSignal.timeout(30000),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: contents,
            generationConfig: {
              maxOutputTokens: 1400,
              temperature: 0.7,
              responseMimeType: "application/json",
              responseSchema: {
                type: "OBJECT",
                properties: {
                  answer: { type: "STRING" },
                  topicTitle: { type: "STRING" },
                  topicSummary: { type: "STRING" }
                },
                required: ["answer", "topicTitle", "topicSummary"]
              }
            }
          })
        }
      );
    } catch (error) {
      console.error("[campaignAi] Gemini request failed:", error && error.name);
      throw new HttpsError("unavailable", "Não foi possível conectar ao provedor de IA.");
    }

    let payload = {};
    try {
      payload = await response.json();
    } catch (error) {
      if (response.ok) {
        throw new HttpsError("unavailable", "A resposta do provedor de IA não pôde ser interpretada.");
      }
    }
    if (!response.ok) {
      if (isQuotaExceeded(response.status, payload)) {
        const nextKey = keyring.records[(index + 1) % keyring.records.length];
        await activeKeyRef.set(nextKey.id);
        continue;
      }
      console.error("[campaignAi] Gemini returned HTTP", response.status);
      throw new HttpsError("unavailable", "O Gemini recusou uma chave da campanha. O mestre deve verificar se ela é válida e está habilitada.");
    }

    const answerText = (payload.candidates && payload.candidates[0] &&
      payload.candidates[0].content && payload.candidates[0].content.parts || [])
      .map(function(part) { return part.text || ""; }).join("\n").trim();
    if (!answerText) {
      throw new HttpsError("unavailable", "A IA não retornou uma resposta de texto.");
    }
    let result;
    try {
      result = parseAiResponse(answerText);
    } catch (error) {
      console.error("[campaignAi] Gemini returned an invalid structured response.");
      throw new HttpsError("unavailable", "A IA não conseguiu organizar o tópico desta resposta. Tente novamente.");
    }
    await activeKeyRef.set(keyRecord.id);
    return result;
  }
  throw new HttpsError("resource-exhausted", "Todas as chaves Gemini cadastradas atingiram o limite de uso. O mestre precisa aguardar a renovação da cota ou adicionar outra chave.");
}

exports.campaignAi = onCall({
  region: "us-central1",
  timeoutSeconds: 60,
  secrets: [keyEncryptionSecret]
}, async function(request) {
  const provider = request.auth && request.auth.token.firebase &&
    request.auth.token.firebase.sign_in_provider;
  if (!request.auth || provider === "anonymous") {
    throw new HttpsError("unauthenticated", "Entre na sua conta para usar a IA da campanha.");
  }

  const uid = request.auth.uid;
  const campaignId = requireCampaignId(request.data && request.data.campaignId);
  const action = request.data && request.data.action;

  if (action === "listKeys") {
    await assertCampaignOwner(uid, campaignId, request.auth.token.name);
    const stored = await getCampaignKeyRecords(campaignId);
    return {
      keys: stored.records.map(function(record) {
        return {
          id: record.id,
          label: record.label,
          lastFour: record.lastFour,
          createdAt: record.createdAt,
          active: record.id === stored.activeKeyId
        };
      })
    };
  }

  if (action === "addKey") {
    await assertCampaignOwner(uid, campaignId, request.auth.token.name);
    const apiKeyValue = String(request.data.apiKey || "").trim();
    const label = String(request.data.label || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
    if (apiKeyValue.length < 20 || apiKeyValue.length > 512) {
      throw new HttpsError("invalid-argument", "A chave Gemini parece inválida.");
    }

    const encryptionKey = requireEncryptionKey();
    const stored = await getCampaignKeyRecords(campaignId);
    let duplicateKey = false;
    for (const record of stored.records) {
      try {
        if (decryptApiKey(record, encryptionKey) === apiKeyValue) {
          duplicateKey = true;
          break;
        }
      } catch (error) {
        console.error("[campaignAi] A stored campaign key could not be decrypted.");
        throw new HttpsError("failed-precondition", "Uma chave da campanha não pôde ser lida. O administrador do site precisa verificar a proteção das chaves.");
      }
    }
    if (duplicateKey) {
      throw new HttpsError("already-exists", "Essa chave já está cadastrada nesta campanha.");
    }

    const keysRef = campaignKeysRef(campaignId);
    const keyRef = keysRef.push();
    const keyRecord = Object.assign(encryptApiKey(apiKeyValue, encryptionKey), {
      label: label || "Chave Gemini",
      lastFour: apiKeyValue.slice(-4),
      createdAt: Date.now()
    });
    const result = await keysRef.transaction(function(current) {
      const currentKeys = current && typeof current === "object" ? current : {};
      if (Object.keys(currentKeys).length >= maxCampaignKeys) return undefined;
      const nextKeys = Object.assign({}, currentKeys);
      nextKeys[keyRef.key] = keyRecord;
      return nextKeys;
    });
    if (!result.committed) {
      throw new HttpsError("resource-exhausted", "Esta campanha já atingiu o limite de cinco chaves Gemini.");
    }
    await database.ref("campaignAiSecrets/" + campaignId + "/activeKeyId")
      .transaction(function(current) { return current || keyRef.key; });
    return { ok: true };
  }

  if (action === "removeKey") {
    await assertCampaignOwner(uid, campaignId, request.auth.token.name);
    const keyId = String(request.data.keyId || "");
    if (!/^[A-Za-z0-9_-]{20}$/.test(keyId)) {
      throw new HttpsError("invalid-argument", "Identificador de chave inválido.");
    }
    const keyRef = campaignKeysRef(campaignId).child(keyId);
    const snapshot = await keyRef.get();
    if (!snapshot.exists()) {
      throw new HttpsError("not-found", "Essa chave não está cadastrada.");
    }
    await keyRef.remove();
    const stored = await getCampaignKeyRecords(campaignId);
    if (stored.activeKeyId === keyId) {
      await database.ref("campaignAiSecrets/" + campaignId + "/activeKeyId")
        .set(stored.records.length ? stored.records[0].id : null);
    }
    return { ok: true };
  }

  if (action === "join") {
    const access = await getCampaignAccess(uid, campaignId, request.auth.token.name);
    await database.ref("campaignAiMembers/" + campaignId + "/" + uid).set({
      expiresAt: Date.now() + membershipTtlMs,
      username: access.username.slice(0, 80)
    });
    return {
      ok: true,
      campaignName: String(access.campaign.nome || "Campanha"),
      canManageKeys: isCampaignOwner(access.campaign, uid)
    };
  }

  if (action === "list") {
    await assertCachedMember(uid, campaignId);
    const beforeKey = String(request.data.beforeKey || "");
    const topicId = String(request.data.topicId || "");
    if (beforeKey && !/^[A-Za-z0-9_-]{20}$/.test(beforeKey)) {
      throw new HttpsError("invalid-argument", "Cursor de histórico inválido.");
    }
    if (topicId && !/^[A-Za-z0-9_-]{20}$/.test(topicId)) {
      throw new HttpsError("invalid-argument", "Tópico inválido.");
    }
    const messagePath = topicId
      ? "campaignAi/" + campaignId + "/topicMessages/" + topicId
      : "campaignAi/" + campaignId + "/messages";
    let query = database.ref(messagePath).orderByKey();
    if (beforeKey) query = query.endAt(beforeKey);
    const snapshot = await query.limitToLast(beforeKey ? 102 : 101).get();
    const messages = [];
    snapshot.forEach(function(child) {
      const value = child.val() || {};
      if (beforeKey && child.key === beforeKey) return;
      messages.push({
        id: child.key,
        role: value.role === "assistant" ? "assistant" : "user",
        authorName: String(value.authorName || "Participante").slice(0, 80),
        text: String(value.text || "").slice(0, 12000),
        createdAt: Number(value.createdAt) || 0,
        topicId: String(value.topicId || "")
      });
    });
    const hasMore = messages.length > 100;
    if (hasMore) messages.shift();
    return { messages: messages, hasMore: hasMore };
  }

  if (action === "listTopics") {
    await assertCachedMember(uid, campaignId);
    const snapshot = await database.ref("campaignAi/" + campaignId + "/topics").get();
    const topics = [];
    snapshot.forEach(function(child) {
      const value = child.val() || {};
      if (!value.title) return;
      topics.push({
        id: child.key,
        title: String(value.title).slice(0, 80),
        summary: String(value.summary || "").slice(0, 500),
        createdAt: Number(value.createdAt) || 0,
        updatedAt: Number(value.updatedAt) || 0
      });
    });
    topics.sort(function(left, right) { return right.updatedAt - left.updatedAt; });
    return { topics: topics };
  }

  if (action !== "send") {
    throw new HttpsError("invalid-argument", "Ação de chat inválida.");
  }
  const prompt = String(request.data.prompt || "").trim();
  if (!prompt || prompt.length > 4000) {
    throw new HttpsError("invalid-argument", "A pergunta deve ter entre 1 e 4000 caracteres.");
  }

  const access = await getCampaignAccess(uid, campaignId, request.auth.token.name);
  const keyring = await loadCampaignKeyring(campaignId);
  await consumeDailyRequest(uid, campaignId);
  await database.ref("campaignAiMembers/" + campaignId + "/" + uid).set({
    expiresAt: Date.now() + membershipTtlMs,
    username: access.username.slice(0, 80)
  });

  const messagesRef = database.ref("campaignAi/" + campaignId + "/messages");
  const historySnapshot = await messagesRef.orderByKey().limitToLast(20).get();
  const history = [];
  historySnapshot.forEach(function(child) {
    const message = child.val();
    if (message && (message.role === "user" || message.role === "assistant")) history.push(message);
  });
  const topicsRef = database.ref("campaignAi/" + campaignId + "/topics");
  const topicsSnapshot = await topicsRef.get();
  const storedTopics = topicsSnapshot.val() || {};
  const topicContext = Object.keys(storedTopics).map(function(id) {
    const topic = storedTopics[id] || {};
    return {
      title: String(topic.title || "").slice(0, 80),
      summary: String(topic.summary || "").slice(0, 500),
      updatedAt: Number(topic.updatedAt) || 0
    };
  }).filter(function(topic) { return topic.title; })
    .sort(function(left, right) { return right.updatedAt - left.updatedAt; })
    .slice(0, 30)
    .map(function(topic) { return { title: topic.title, summary: topic.summary }; });
  const aiResult = await generateAnswer(access.campaign, history, prompt, campaignId, keyring, topicContext);
  const now = Date.now();
  const topicId = findExistingTopicId(storedTopics, aiResult.topicTitle) || topicsRef.push().key;
  const topic = storedTopics[topicId] || {};
  const userMessageId = messagesRef.push().key;
  const assistantMessageId = messagesRef.push().key;
  const userMessage = {
    role: "user",
    authorUid: uid,
    authorName: access.username.slice(0, 80) || "Participante",
    text: prompt,
    createdAt: now,
    topicId: topicId
  };
  const assistantMessage = {
    role: "assistant",
    authorName: "IA da campanha",
    text: aiResult.answer,
    createdAt: now + 1,
    topicId: topicId
  };
  const rootUpdates = {};
  rootUpdates["campaignAi/" + campaignId + "/messages/" + userMessageId] = userMessage;
  rootUpdates["campaignAi/" + campaignId + "/messages/" + assistantMessageId] = assistantMessage;
  rootUpdates["campaignAi/" + campaignId + "/topicMessages/" + topicId + "/" + userMessageId] = userMessage;
  rootUpdates["campaignAi/" + campaignId + "/topicMessages/" + topicId + "/" + assistantMessageId] = assistantMessage;
  rootUpdates["campaignAi/" + campaignId + "/topics/" + topicId] = {
    title: aiResult.topicTitle,
    summary: aiResult.topicSummary,
    createdAt: Number(topic.createdAt) || now,
    updatedAt: now + 1
  };
  await database.ref().update(rootUpdates);
  return { ok: true, topicId: topicId, topicTitle: aiResult.topicTitle };
});
