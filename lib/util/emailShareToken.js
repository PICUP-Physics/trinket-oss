// Issues and verifies the short-lived token that accompanies a
// "share this trinket by email" request. The signing key is derived from the
// session cookie password with HKDF, so it is a separate key from the one
// used for session cookies.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('config');

const TTL_SECONDS = 86400;
const TOKEN_TYPE = 'email-share';
const KEY_INFO = 'trinket/email-share-token/v1';
const MIN_PASSWORD_LENGTH = 32;

// Read at call time: the password may be set during app initialisation.
// Returns a Buffer, or null when no usable password is configured.
function deriveKey() {
  const password = config.app.plugins.session.cookieOptions.password;
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return null;
  }
  return Buffer.from(crypto.hkdfSync('sha256', password, '', KEY_INFO, 32));
}

const hasShortCode = (shortCode) => typeof shortCode === 'string' && shortCode.length > 0;

function issue(shortCode) {
  if (!hasShortCode(shortCode)) return '';
  const key = deriveKey();
  if (!key) return '';
  return jwt.sign(
    { typ: TOKEN_TYPE, shortCode: shortCode },
    key,
    { algorithm: 'HS256', expiresIn: TTL_SECONDS }
  );
}

function verify(token, shortCode) {
  try {
    if (!hasShortCode(shortCode)) return false;
    const key = deriveKey();
    if (!key || typeof token !== 'string' || !token) return false;
    const payload = jwt.verify(token, key, { algorithms: ['HS256'] });
    return !!payload && payload.typ === TOKEN_TYPE && payload.shortCode === shortCode;
  } catch (e) {
    return false;
  }
}

module.exports = { issue, verify, TTL_SECONDS };
