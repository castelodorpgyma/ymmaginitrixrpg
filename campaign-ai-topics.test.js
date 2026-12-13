SS"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  findExistingTopicId,
  normalizeTopicTitle,
  parseAiResponse
} = require("../lib/campaign-ai-topics");

test("topic matching ignores case, accents, and punctuation", function() {
  assert.equal(normalizeTopicTitle("A Maldição: o dragão!"), "a maldicao o dragao");
  assert.equal(findExistingTopicId({
    "topic-id": { title: "A Maldição do Dragão" }
  }, "a maldicao do dragao!"), "topic-id");
});

test("AI response parser trims and bounds topic metadata", function() {
  const parsed = parseAiResponse(JSON.stringify({
    answer: "  Resposta útil  ",
    topicTitle: "  Combate   contra o dragão ",
    topicSummary: "  A campanha discutiu a estratégia.  "
  }));
  assert.deepEqual(parsed, {
    answer: "Resposta útil",
    topicTitle: "Combate contra o dragão",
    topicSummary: "A campanha discutiu a estratégia."
  });
});

test("AI response parser rejects malformed or incomplete topic summaries", function() {
  assert.throws(function() { parseAiResponse("not json"); });
  assert.throws(function() {
    parseAiResponse(JSON.stringify({ answer: "ok", topicTitle: "Tópico" }));
  });
});
