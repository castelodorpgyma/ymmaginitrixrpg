"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { campaignAccess, isCampaignOwner } = require("../lib/campaign-access");

const data = {
  campanhas: [{
    id: "campaign-1",
    mestreId: "owner-1",
    coMestres: ["co-1"],
    ajudantes: ["helper-1"],
    banidos: ["blocked"]
  }],
  players: [{ campanha: "campaign-1", ownerId: "player-1", player: "Player One" }]
};

function access(uid, username, roleMetadata) {
  return campaignAccess({
    uid: uid,
    username: username || "",
    campaignId: "campaign-1",
    sharedData: data,
    roleMetadata: roleMetadata || {}
  }).allowed;
}

test("campaign owner, linked character owner, and campaign roles can use it", function() {
  assert.equal(access("owner-1"), true);
  assert.equal(access("player-1"), true);
  assert.equal(access("co-1"), true);
  assert.equal(access("helper-1"), true);
});

test("only the campaign master is the owner allowed to manage campaign keys", function() {
  assert.equal(isCampaignOwner(data.campanhas[0], "owner-1"), true);
  assert.equal(isCampaignOwner(data.campanhas[0], "co-1"), false);
  assert.equal(isCampaignOwner(data.campanhas[0], "player-1"), false);
});

test("a matching display name alone cannot grant access", function() {
  assert.equal(access("outsider", "player one"), false);
});

test("unrelated and banned accounts are denied", function() {
  assert.equal(access("outsider"), false);
  assert.equal(access("outsider", "blocked"), false);
});

test("role metadata applies to the matching campaign only", function() {
  assert.equal(access("helper-2", "", { ajudantes: ["helper-2"] }), true);
  assert.equal(campaignAccess({
    uid: "helper-2",
    campaignId: "other-campaign",
    sharedData: data,
    roleMetadata: { ajudantes: ["helper-2"] }
  }).allowed, false);
});
