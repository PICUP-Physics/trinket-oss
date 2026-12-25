// May an LTI launch be linked to an existing trinket account on the strength of
// the email it carries? `platform` is an LtiPlatform document, or the LTI 1.1
// shim { id, issuer, name, ownerUserId }. Reads only what the caller already holds.
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function mayLinkByEmail(account, platform) {
  if (!account || !platform) return false;

  // the connection's own owner: who minted the 1.1 key, or initiated the registration
  if (platform.ownerUserId && String(platform.ownerUserId) === String(account.id)) return true;
  var initiator = normalizeEmail(platform.initiatedByEmail);
  if (initiator && initiator === normalizeEmail(account.email)) return true;

  // anyone else needs platform linking enabled, which never covers a site admin
  if (account.hasRole('admin')) return false;
  return platform.linkAccountsByEmail === true;
}

module.exports = { mayLinkByEmail: mayLinkByEmail };
