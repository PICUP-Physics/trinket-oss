// Report for site operators: which LTI identities sit on an account they did not
// create, and would the current linking rule (ltiEmailLink) link them today?
// Links the rule covers are only counted; the rest are listed. Reads only.
var User            = require('../models/user');
var LtiUserIdentity = require('../models/ltiUserIdentity');
var LtiPlatform     = require('../models/ltiPlatform');
var LtiConsumer     = require('../models/ltiConsumer');
var ltiEmailLink    = require('./ltiEmailLink');
var ltiProvision    = require('./ltiProvision');
var dates           = require('./dates');

var LTI11_PREFIX = 'lti11:';

// When an identity row was written. `lastUpdated`, not `created`: on the Firestore
// backend a new document's `created` holds the time the server process started,
// and an identity row is only rewritten when it is pointed at another account.
function writtenAt(doc) {
  return dates.toDate(doc && doc.lastUpdated) || dates.toDate(doc && doc.created);
}

function time(doc) {
  var d = writtenAt(doc);
  return d ? d.getTime() : Infinity;
}

function unique(list) {
  return Object.keys(list.reduce(function(seen, v) { seen[v] = true; return seen; }, {}));
}

// Every read this report makes: each identity, each distinct account an identity
// points at (batched), each platform and each 1.1 key.
function load() {
  return Promise.all([
    Promise.resolve(LtiUserIdentity.find({})),
    Promise.resolve(LtiPlatform.find({})),
    Promise.resolve(LtiConsumer.find({}))
  ]).then(function(found) {
    var identities = found[0] || [];
    var userIds = unique(identities.map(function(i) { return String(i.userId); }));
    return Promise.resolve(User.findByIds(userIds)).then(function(users) {
      return { identities: identities, users: users || [], platforms: found[1] || [], consumers: found[2] || [] };
    });
  });
}

// The connection records an identity's issuer points at: the 1.1 key (in the
// shape the launch gives ltiEmailLink), or every active platform registered for
// the issuer. An identity does not record which client_id it came through, so
// when platforms share an issuer (every cloud Canvas does) a link is only taken
// as covered when all of them would allow it.
function connectionsFor(iss, platformsByIssuer, consumersByKey) {
  if (iss.indexOf(LTI11_PREFIX) === 0) {
    var consumer = consumersByKey[iss.slice(LTI11_PREFIX.length)];
    return consumer ? [{ name: consumer.name, ownerUserId: consumer.ownerUserId, lti11: true,
                         linkAccountsByEmail: consumer.linkAccountsByEmail }] : [];
  }
  return (platformsByIssuer[iss] || []).filter(function(p) { return !p.status || p.status === 'active'; });
}

function reasonFor(account, connections, allowing) {
  if (!connections.length) return 'no active connection record';
  if (allowing) return 'allowed by only ' + allowing + ' of the ' + connections.length + ' platforms sharing this issuer';
  if (account.hasRole('admin')) return 'site admin account';
  if (connections[0].lti11) {
    return connections[0].linkAccountsByEmail === true ? 'not a student account' : 'linking is off for this key';
  }
  return connections.length > 1
    ? 'linking is off for all ' + connections.length + ' platforms sharing this issuer'
    : 'linking is off for this platform';
}

// Did this identity's first launch create the account? Only LTI-created accounts
// qualify: the one holding this identity's placeholder email, or else the
// earliest identity on the account. (If the creating identity's row is gone, the
// earliest one left is taken for it; the stored data cannot tell them apart.)
function createdAccount(identity, account, siblings) {
  if (account.source !== 'lti') return false;
  if (account.email === ltiProvision.placeholderEmail(identity.iss, identity.sub)) return true;
  if (/@lti\.local$/.test(account.email || '')) return false;
  if (siblings.length > 1 && time(siblings[0]) === time(siblings[1])) return false;
  return siblings[0] === identity;
}

function classify(data, opts) {
  var showEmails = !!(opts && opts.emails);
  var usersById = {};
  data.users.forEach(function(u) { usersById[String(u.id)] = u; });
  var platformsByIssuer = {};
  data.platforms.forEach(function(p) { (platformsByIssuer[p.issuer] = platformsByIssuer[p.issuer] || []).push(p); });
  var consumersByKey = {};
  data.consumers.forEach(function(c) { consumersByKey[c.key] = c; });
  var byUser = {};
  data.identities.forEach(function(i) { (byUser[String(i.userId)] = byUser[String(i.userId)] || []).push(i); });
  Object.keys(byUser).forEach(function(id) { byUser[id].sort(function(a, b) { return time(a) - time(b); }); });

  var summary = {
    identities: data.identities.length, accounts: data.users.length,
    platforms: data.platforms.length, keys: data.consumers.length,
    documentsRead: data.identities.length + data.users.length + data.platforms.length + data.consumers.length,
    createdOwnAccount: 0, coveredByRule: 0, listed: 0, accountMissing: 0
  };
  var rows = [];

  data.identities.forEach(function(identity) {
    var account = usersById[String(identity.userId)];
    if (!account) { summary.accountMissing++; return; }
    if (createdAccount(identity, account, byUser[String(identity.userId)])) { summary.createdOwnAccount++; return; }

    var connections = connectionsFor(String(identity.iss), platformsByIssuer, consumersByKey);
    var allowing = connections.filter(function(c) { return ltiEmailLink.mayLinkByEmail(account, c); }).length;
    if (connections.length && allowing === connections.length) { summary.coveredByRule++; return; }

    var written = writtenAt(identity);
    var row = {
      iss: identity.iss,
      connection: connections.map(function(c) { return c.name || c.clientId || ''; }).filter(Boolean).join(', '),
      sub: identity.sub,
      userId: String(account.id),
      username: account.username,
      admin: !!account.hasRole('admin'),
      accountSource: account.source || '',
      linkedOn: written ? written.toISOString().slice(0, 10) : '',
      reason: reasonFor(account, connections, allowing)
    };
    if (showEmails) row.email = account.email;
    rows.push(row);
  });

  // connections that reach a site admin first; within a connection, admins first
  var reachesAdmin = {};
  rows.forEach(function(r) { if (r.admin) reachesAdmin[r.iss] = true; });
  rows.sort(function(a, b) {
    if (!!reachesAdmin[a.iss] !== !!reachesAdmin[b.iss]) return reachesAdmin[a.iss] ? -1 : 1;
    if (a.iss !== b.iss) return a.iss < b.iss ? -1 : 1;
    if (a.admin !== b.admin) return a.admin ? -1 : 1;
    return String(a.username) < String(b.username) ? -1 : (String(a.username) > String(b.username) ? 1 : 0);
  });
  summary.listed = rows.length;
  return { rows: rows, summary: summary };
}

function count(n, singular, plural) {
  return n + ' ' + (n === 1 ? singular : (plural || singular + 's'));
}

function format(result) {
  var s = result.summary;
  var lines = [];
  if (!s.identities) {
    lines.push('No LTI identities found in this database.');
  } else if (!result.rows.length) {
    lines.push('Nothing to list: the current rule covers every link to an existing account.');
  } else {
    lines.push('Links to an existing account that the current rule would not, or might not, make: ' + result.rows.length);
    var lastIss = null;
    result.rows.forEach(function(r) {
      if (r.iss !== lastIss) {
        lines.push('');
        lines.push(r.iss + (r.connection ? ' (' + r.connection + ')' : ''));
        lastIss = r.iss;
      }
      lines.push('  ' + [
        r.reason,
        'account ' + r.userId,
        r.username,
        r.email,
        r.admin ? 'SITE ADMIN' : null,
        'source ' + (r.accountSource || 'unknown'),
        'linked ' + (r.linkedOn || 'unknown'),
        'sub ' + r.sub
      ].filter(Boolean).join(' | '));
    });
  }
  lines.push('');
  lines.push('Checked ' + count(s.identities, 'identity', 'identities') + ', ' + count(s.accounts, 'account') + ', ' +
    count(s.platforms, 'platform') + ', ' + count(s.keys, 'key') + ' (' + count(s.documentsRead, 'document') + ' read).');
  lines.push('  ' + s.createdOwnAccount + ' created their own account');
  lines.push('  ' + s.coveredByRule + ' linked to an existing account and covered by the current rule');
  lines.push('  ' + s.listed + ' listed above');
  lines.push('  ' + s.accountMissing + ' point at an account that no longer exists');
  return lines.join('\n');
}

module.exports = { load: load, classify: classify, format: format };
