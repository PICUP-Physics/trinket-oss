const flow     = require('../../helpers/flow.cjs');
const defaults = require('../../helpers/defaults');
const config   = require('config');
const jwt      = require('jsonwebtoken');
const path     = require('path');
const nunjucks = require('nunjucks');
const mailer   = require('../../../lib/util/mailer');
const emailShareToken = require('../../../lib/util/emailShareToken');
const recaptcha = require('../../../lib/util/recaptcha');
const Store     = require('../../../lib/util/store');
const helpers   = require('../../../lib/util/helpers');

// The email controller renders a nunjucks template; configure the global
// environment the same way trinket.test.js does.
nunjucks.configure(path.join(__dirname, '../../../lib/views'));

beforeEach(() => {
  flow.cookies = {};
});

describe('Share by email: token checks', () => {
  let trinketId, trinketShortCode, pythonWasEnabled;

  beforeEach(async () => {
    vi.spyOn(mailer, 'isConfigured').mockReturnValue(true);
    vi.spyOn(mailer, 'send').mockResolvedValue(undefined);
    pythonWasEnabled = config.features.trinkets.python;
    config.features.trinkets.python = true;

    await flow.switchUser('user');
    await flow.createTrinket();
    trinketId        = flow.lastResponse.body.data.id;
    trinketShortCode = flow.lastResponse.body.data.shortCode;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.features.trinkets.python = pythonWasEnabled;
  });

  function body(token) {
    const b = {
      email:   defaults.user.email,
      name:    defaults.user.fullname,
      replyTo: defaults.user.email,
    };
    if (token !== undefined) b.token = token;
    return b;
  }

  it('rejects a token signed with the legacy configured-secret key', async () => {
    const token = jwt.sign({ shortCode: trinketShortCode }, 'undefined' + trinketShortCode);
    await flow.switchUser('');
    await flow.emailTrinket(trinketId, body(token));
    expect(flow.lastResponse.statusCode).toEqual(403);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('rejects a token signed with config.app.mail.secret plus the short code', async () => {
    const token = jwt.sign({ shortCode: trinketShortCode }, config.app.mail.secret + trinketShortCode);
    await flow.switchUser('');
    await flow.emailTrinket(trinketId, body(token));
    expect(flow.lastResponse.statusCode).toEqual(403);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('rejects a token issued for a different trinket', async () => {
    const token = emailShareToken.issue('someOtherCode');
    await flow.switchUser('');
    await flow.emailTrinket(trinketId, body(token));
    expect(flow.lastResponse.statusCode).toEqual(403);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('rejects a token that is not a JWT', async () => {
    await flow.switchUser('');
    await flow.emailTrinket(trinketId, body('not-a-jwt'));
    expect(flow.lastResponse.statusCode).toEqual(403);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('accepts a signed-in sender who sends an unusable token', async () => {
    await flow.emailTrinket(trinketId, body('stale-garbage'));
    expect(flow.lastResponse.statusCode).toEqual(200);
    expect(mailer.send).toHaveBeenCalledOnce();
  });

  it('accepts a second signed-in user without a token', async () => {
    await flow.switchUser('user2');
    await flow.emailTrinket(trinketId, body());
    expect(flow.lastResponse.statusCode).toEqual(200);
    expect(mailer.send).toHaveBeenCalledOnce();
  });

  describe('sender requirement and hourly limit', () => {
    it('refuses an anonymous sender when reCAPTCHA is not configured', async () => {
      const bump = vi.spyOn(Store, 'bump');
      const token = emailShareToken.issue(trinketShortCode);
      await flow.switchUser('');
      await flow.emailTrinket(trinketId, body(token));
      expect(flow.lastResponse.statusCode).toEqual(403);
      expect(mailer.send).not.toHaveBeenCalled();
      expect(bump).not.toHaveBeenCalled();
    });

    it('accepts an anonymous sender with a valid token when reCAPTCHA is configured', async () => {
      vi.spyOn(recaptcha, 'isConfigured').mockReturnValue(true);
      const token = emailShareToken.issue(trinketShortCode);
      await flow.switchUser('');
      await flow.emailTrinket(trinketId, body(token));
      expect(flow.lastResponse.statusCode).toEqual(200);
      expect(mailer.send).toHaveBeenCalledOnce();
    });

    it('does not count a request refused for an invalid token', async () => {
      vi.spyOn(recaptcha, 'isConfigured').mockReturnValue(true);
      const bump = vi.spyOn(Store, 'bump');
      await flow.switchUser('');
      await flow.emailTrinket(trinketId, body(emailShareToken.issue('someOtherCode')));
      expect(flow.lastResponse.statusCode).toEqual(403);
      expect(bump).not.toHaveBeenCalled();
    });

    it('returns 429 after the hourly limit', async () => {
      vi.spyOn(Store, 'bump').mockResolvedValue(11);
      await flow.emailTrinket(trinketId, body());
      expect(flow.lastResponse.statusCode).toEqual(429);
      expect(mailer.send).not.toHaveBeenCalled();
    });

    it('allows the tenth send in the hour', async () => {
      vi.spyOn(Store, 'bump').mockResolvedValue(10);
      await flow.emailTrinket(trinketId, body());
      expect(flow.lastResponse.statusCode).toEqual(200);
      expect(mailer.send).toHaveBeenCalledOnce();
    });

    it('counts sends under a per-client key with a one-hour window', async () => {
      const bump = vi.spyOn(Store, 'bump');
      await flow.emailTrinket(trinketId, body());
      expect(flow.lastResponse.statusCode).toEqual(200);
      expect(bump).toHaveBeenCalledWith(expect.stringMatching(/^rate:share-email:/), 3600);
    });

    it('keys the counter on the rightmost forwarded address', async () => {
      const bump = vi.spyOn(Store, 'bump').mockResolvedValue(1);
      const reply = vi.fn();
      await helpers.emailShareGate({
        user: { id: 'u' },
        headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2' },
        info: { remoteAddress: '9.9.9.9' }
      }, reply);
      expect(bump).toHaveBeenCalledWith('rate:share-email:2.2.2.2', 3600);
      expect(reply).toHaveBeenCalledWith(true);
    });
  });

  describe('name length', () => {
    it('fails validation for a name of 101 characters', async () => {
      await flow.emailTrinket(trinketId, Object.assign(body(), { name: 'a'.repeat(101) }));
      // Validation failures are reported as a 200 whose body carries flash.validation.
      expect(flow.lastResponse.body.flash.validation.name).toMatch(/length/);
      expect(mailer.send).not.toHaveBeenCalled();
    });

    it('accepts a name of 100 characters', async () => {
      await flow.emailTrinket(trinketId, Object.assign(body(), { name: 'a'.repeat(100) }));
      expect(flow.lastResponse.statusCode).toEqual(200);
      expect(mailer.send).toHaveBeenCalledOnce();
    });
  });

  describe('dialog markup', () => {
    it('name field carries the same length limit as the route', async () => {
      // The dialog is rendered only when mail credentials are configured.
      const mail = config.app.mail;
      const saved = { from: mail.from, key: mail.key };
      mail.from = 'noreply@example.test';
      mail.key = 'test-key';
      try {
        await flow.getEmbeddedTrinket(trinketId, 'python');
      } finally {
        mail.from = saved.from;
        mail.key = saved.key;
      }
      expect(flow.lastResponse.statusCode).toEqual(200);
      const html = flow.lastResponse.text;
      const tag = html.match(/<input\b[^>]*\bid="share-yourname"[^>]*>/);
      expect(tag).not.toBeNull();
      expect(tag[0]).toMatch(/\bmaxlength="100"/);
    });
  });

  describe('counter store failure', () => {
    it('responds 500 when the counter store is unavailable', async () => {
      vi.spyOn(Store, 'bump').mockRejectedValue(new Error('store unavailable'));
      await flow.emailTrinket(trinketId, body());
      expect(flow.lastResponse.statusCode).toEqual(500);
      expect(mailer.send).not.toHaveBeenCalled();
    });
  });
});
