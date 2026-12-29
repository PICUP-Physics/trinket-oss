// May an LTI launch be linked to an existing trinket account on the strength of
// the email it carries? `platform` is an LtiPlatform document, or the LTI 1.1
// shim { id, issuer, name, ownerUserId, linkAccountsByEmail, lti11: true }. Reads only
// what the caller already holds.
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

// A student account: no site admin or instructor standing, and no course role above student.
// Any course role added later counts as above student until it is listed here.
function isStudentAccount(account) {
  if (account.hasRole('admin') || account.isInstructor) return false;
  return (account.roles || []).every(function(entry) {
    return !/^course(:|$)/.test(entry.context || '') || (entry.roles || []).every(function(role) {
      return role === 'course-student';
    });
  });
}

// opts.isInstructor: the launch itself was recognized as an instructor's, which covers an
// approved instructor whose account does not carry the flag yet.
function mayLinkByEmail(account, platform, opts) {
  if (!account || !platform) return false;

  // the connection's own owner: who minted the 1.1 key, or initiated the registration
  if (platform.ownerUserId && String(platform.ownerUserId) === String(account.id)) return true;
  var initiator = normalizeEmail(platform.initiatedByEmail);
  if (initiator && initiator === normalizeEmail(account.email)) return true;

  // anyone else needs linking enabled for the connection
  if (platform.linkAccountsByEmail !== true) return false;

  // Whoever holds a 1.1 key's secret can sign a launch with any email, so a key reaches
  // student accounts only. A 1.3 platform reaches everyone but site admins.
  if (platform.lti11) return isStudentAccount(account) && !(opts && opts.isInstructor);
  return !account.hasRole('admin');
}

module.exports = { mayLinkByEmail: mayLinkByEmail, isStudentAccount: isStudentAccount };
