// "Sign in to connect your account" (LTI-SPEC §8.2). A first launch that would create an
// account stops and lets the person choose. Two sealed values carry the state between
// requests, because a launch in an LMS frame may have no cookies and Cloud Run instances
// share no memory:
//
//   launch  - the verified launch, held only in the choice page's forms, never in a URL.
//             Resuming it signs its person in, so it is used once.
//   connect - who is asking to be connected, held only in a cookie that the choice page's
//             own form sets. A copied address therefore does nothing in another browser.
//
// Both are AES-256-GCM blobs inside a JWT signed with the tool key, which supplies the expiry.
var crypto  = require('crypto');
var config  = require('config');
var ltiKeys = require('./ltiKeys');
var publicHostname = require('./publicHostname');

var TTL_SECONDS = 30 * 60;
var COOKIE      = 'lti-connect';
var COOKIE_PATH = '/lti/account';

var _key = null;
function key() {
  if (_key) return _key;
  var pk = ltiKeys.getPrivateKey();
  if (!pk) return null;
  _key = Buffer.from(crypto.hkdfSync('sha256', pk.export({ type: 'pkcs8', format: 'der' }), '', 'lti-connect/enc', 32));
  return _key;
}

function seal(kind, data) {
  var iv = crypto.randomBytes(12);
  var cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(kind));
  var enc = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return ltiKeys.signJwt({
    typ: 'lti-connect-' + kind,
    enc: enc.toString('base64url'), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url')
  }, { expiresIn: TTL_SECONDS });
}

// The sealed data, or null when it is absent, altered, expired or of the other kind.
function open(kind, token) {
  if (typeof token !== 'string' || !token || !key()) return null;
  try {
    var p = ltiKeys.verifyJwt(token);
    if (!p || p.typ !== 'lti-connect-' + kind) return null;
    var decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(p.iv, 'base64url'));
    decipher.setAAD(Buffer.from(kind));
    decipher.setAuthTag(Buffer.from(p.tag, 'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(p.enc, 'base64url')), decipher.final()]).toString('utf8'));
  } catch (e) {
    return null;
  }
}

function newId() { return crypto.randomBytes(12).toString('base64url'); }

// Thrown by ltiProvision in place of creating an account; the launch handler answers it
// with the choice page.
function AskFirst(person, claims) {
  this.askFirst = true;
  this.person   = person;   // { iss, sub, email, name, connection }
  this.claims   = claims;
}

// Did this request come from one of our own pages? A browser too old to send
// Sec-Fetch-Site still sends Origin on a POST. Neither present means no.
function fromOurOwnPage(request) {
  var site = request.headers['sec-fetch-site'];
  if (site) return site === 'same-origin';
  var origin = request.headers.origin;
  if (!origin) return false;
  var ours = publicHostname.resolve(request.headers, request.info.hostname,
    [config.app.url.hostname].concat(config.app.url.knownHosts || []));
  try { return new URL(origin).hostname === ours; } catch (e) { return false; }
}

// May the signed-in account be connected to the person who launched?
function refusal(user, person) {
  if (String(user.email || '').trim().toLowerCase() !== person.email) return 'other-email';
  if (user.hasRole('admin')) return 'site-admin';
  return null;
}

// Read from the raw header: other cookies on this host must not be able to break it.
function fromCookie(request) {
  var found = String(request.headers.cookie || '').split(/;\s*/).filter(function(c) {
    return c.indexOf(COOKIE + '=') === 0;
  })[0];
  return found ? open('connect', found.slice(COOKIE.length + 1)) : null;
}

function cookieHeader(value, secure) {
  return COOKIE + '=' + value + '; Max-Age=' + TTL_SECONDS +
    '; Path=' + COOKIE_PATH + '; HttpOnly; SameSite=Lax' + (secure ? '; Secure' : '');
}

module.exports = {
  TTL_SECONDS    : TTL_SECONDS,
  COOKIE         : COOKIE,
  // Without a tool key nothing can be sealed, so launches go on as they did before.
  available      : function() { return !!key(); },
  seal           : seal,
  open           : open,
  newId          : newId,
  AskFirst       : AskFirst,
  fromOurOwnPage : fromOurOwnPage,
  refusal        : refusal,
  fromCookie     : fromCookie,
  cookieHeader   : cookieHeader
};
