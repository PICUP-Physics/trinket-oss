const flow     = require('../../helpers/flow.cjs');
const defaults = require('../../helpers/defaults');
const config   = require('config');
const jwt      = require('jsonwebtoken');
const path     = require('path');
const nunjucks = require('nunjucks');
const mailer   = require('../../../lib/util/mailer');
const emailShareToken = require('../../../lib/util/emailShareToken');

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
});
