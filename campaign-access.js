"use strict";

function hasId(values, uid) {
  return Array.isArray(values) && values.some(function(value) {
    return String(value) === uid;
  });
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function isCampaignOwner(campaign, uid) {
  return !!(campaign && uid && String(campaign.mestreId || "") === String(uid));
}

function campaignAccess(options) {
  var uid = String(options.uid || "");
  var campaignId = String(options.campaignId || "");
  var username = String(options.username || "").trim().toLowerCase();
  var sharedData = options.sharedData || {};
  var roleMetadata = options.roleMetadata || {};
  var campaigns = Array.isArray(sharedData.campanhas) ? sharedData.campanhas : [];
  var players = Array.isArray(sharedData.players) ? sharedData.players : [];
  var campaign = campaigns.find(function(item) {
    return item && String(item.id) === campaignId;
  });

  if (!uid || !campaign) return { allowed: false, campaign: null };
  if (isCampaignOwner(campaign, uid)) return { allowed: true, campaign: campaign };

  var banned = list(campaign.banidos).concat(list(roleMetadata.banidos));
  if (username && banned.some(function(value) {
    return String(value).trim().toLowerCase() === username;
  })) return { allowed: false, campaign: campaign };

  var roleIds = list(campaign.coMestres).concat(list(campaign.ajudantes));
  roleIds = roleIds.concat(list(roleMetadata.coMestres), list(roleMetadata.ajudantes));
  if (hasId(roleIds, uid) || hasId(campaign.membros, uid)) return { allowed: true, campaign: campaign };

  var isPlayer = players.some(function(sheet) {
    return !!(sheet && String(sheet.campanha || "") === campaignId && sheet.ownerId &&
      String(sheet.ownerId) === uid);
  });
  return { allowed: isPlayer, campaign: campaign };
}

module.exports = {
  campaignAccess: campaignAccess,
  isCampaignOwner: isCampaignOwner
};
