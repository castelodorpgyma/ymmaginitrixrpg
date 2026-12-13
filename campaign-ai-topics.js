"use strict";

function normalizeTopicTitle(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseAiResponse(text) {
  const parsed = JSON.parse(String(text || ""));
  const answer = String(parsed.answer || "").trim();
  const topicTitle = String(parsed.topicTitle || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const topicSummary = String(parsed.topicSummary || "").replace(/\s+/g, " ").trim().slice(0, 500);
  if (!answer || !topicTitle || !topicSummary) {
    throw new Error("The AI response is missing required fields.");
  }
  return {
    answer: answer.slice(0, 12000),
    topicTitle: topicTitle,
    topicSummary: topicSummary
  };
}

function findExistingTopicId(topics, title) {
  const normalizedTitle = normalizeTopicTitle(title);
  if (!normalizedTitle) return "";
  const entry = Object.keys(topics || {}).find(function(id) {
    const topic = topics[id] || {};
    return normalizeTopicTitle(topic.title) === normalizedTitle;
  });
  return entry || "";
}

module.exports = {
  findExistingTopicId: findExistingTopicId,
  normalizeTopicTitle: normalizeTopicTitle,
  parseAiResponse: parseAiResponse
};
