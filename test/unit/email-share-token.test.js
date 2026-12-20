const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('config');
const token = require('../../lib/util/emailShareToken');

const b64url = (s) => Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const derive = (password) => Buffer.from(
  crypto.hkdfSync('sha256', password, '', 'trinket/email-share-token/v1', 32)
);

describe('emailShareToken', () => {
  const cookieOptions = config.app.plugins.session.cookieOptions;
  const originalPassword = cookieOptions.password;
  const password = 'x'.repeat(40);

  beforeEach(() => { cookieOptions.password = password; });
  afterEach(() => { cookieOptions.password = originalPassword; });

  it('exports a 24 hour TTL', () => {
    expect(token.TTL_SECONDS).toBe(86400);
  });

  it('verifies an issued token for the same short code', () => {
    expect(token.verify(token.issue('abc'), 'abc')).toBe(true);
  });

  it('rejects a token for another short code', () => {
    expect(token.verify(token.issue('abc'), 'other')).toBe(false);
  });

  it('issues a token with the expected payload and lifetime', () => {
    const decoded = jwt.decode(token.issue('abc'));
    expect(decoded.typ).toBe('email-share');
    expect(decoded.shortCode).toBe('abc');
    expect(decoded.exp - decoded.iat).toBe(86400);
  });

  it('accepts a token signed with the independently derived key', () => {
    const t = jwt.sign({ typ: 'email-share', shortCode: 'abc' }, derive(password), { algorithm: 'HS256' });
    expect(token.verify(t, 'abc')).toBe(true);
  });

  it('rejects a token signed with a different key', () => {
    const t = jwt.sign({ typ: 'email-share', shortCode: 'abc' }, 'undefined' + 'abc');
    expect(token.verify(t, 'abc')).toBe(false);
  });

  it('rejects a token signed with a different algorithm', () => {
    const t = jwt.sign({ typ: 'email-share', shortCode: 'abc' }, derive(password), { algorithm: 'HS512' });
    expect(token.verify(t, 'abc')).toBe(false);
  });

  it('rejects an unsigned token', () => {
    const t = b64url('{"alg":"none","typ":"JWT"}') + '.' +
      b64url(JSON.stringify({ typ: 'email-share', shortCode: 'abc' })) + '.';
    expect(token.verify(t, 'abc')).toBe(false);
  });

  it('rejects a token without the email-share type', () => {
    const key = derive(password);
    expect(token.verify(jwt.sign({ shortCode: 'abc' }, key), 'abc')).toBe(false);
    expect(token.verify(jwt.sign({ typ: 'other', shortCode: 'abc' }, key), 'abc')).toBe(false);
  });

  it('rejects an expired token', () => {
    const now = Math.floor(Date.now() / 1000);
    const t = jwt.sign(
      { typ: 'email-share', shortCode: 'abc', iat: now - 200, exp: now - 100 },
      derive(password),
      { algorithm: 'HS256' }
    );
    expect(token.verify(t, 'abc')).toBe(false);
  });

  it('returns false for non-token input without throwing', () => {
    [undefined, '', 123, {}].forEach((input) => {
      expect(token.verify(input, 'abc')).toBe(false);
    });
  });

  it('issues nothing and verifies nothing when the password is empty or short', () => {
    ['', 'y'.repeat(31)].forEach((short) => {
      const good = token.issue('abc');
      cookieOptions.password = short;
      expect(token.issue('abc')).toBe('');
      expect(token.verify(good, 'abc')).toBe(false);
      expect(token.verify('anything', 'abc')).toBe(false);
      cookieOptions.password = password;
    });
  });

  it('rejects a token issued under a different password', () => {
    const t = token.issue('abc');
    cookieOptions.password = 'z'.repeat(40);
    expect(token.verify(t, 'abc')).toBe(false);
  });

  it('returns an empty token without a short code', () => {
    [undefined, '', 123].forEach((code) => {
      expect(token.issue(code)).toBe('');
    });
  });

  it('does not verify without a short code', () => {
    expect(token.verify(token.issue('abc'), undefined)).toBe(false);
    expect(token.verify(token.issue('abc'), '')).toBe(false);
  });

  it('does not verify a token whose payload has no short code', () => {
    const t = jwt.sign({ typ: 'email-share' }, derive(password), { algorithm: 'HS256' });
    expect(token.verify(t, undefined)).toBe(false);
  });
});
