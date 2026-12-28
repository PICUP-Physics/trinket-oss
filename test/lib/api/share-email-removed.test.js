const flow   = require('../../helpers/flow.cjs');
const config = require('config');
const mailer = require('../../../lib/util/mailer');

beforeEach(() => {
  flow.cookies = {};
});

describe('Share by email has been removed', () => {
  let trinketId, trinketLang;
  let pythonWasEnabled;

  beforeEach(async () => {
    vi.spyOn(mailer, 'isConfigured').mockReturnValue(true);
    vi.spyOn(mailer, 'send').mockResolvedValue(undefined);
    pythonWasEnabled = config.features.trinkets.python;
    config.features.trinkets.python = true;

    await flow.switchUser('user');
    await flow.createTrinket();
    trinketId   = flow.lastResponse.body.data.id;
    trinketLang = flow.lastResponse.body.data.lang;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.features.trinkets.python = pythonWasEnabled;
  });

  const body = { email: 'a@example.com', name: 'A', replyTo: 'b@example.com' };

  it('answers 404 for the old email endpoint when signed in', async () => {
    await flow.post('/api/trinkets/' + trinketId + '/email', body);
    expect(flow.lastResponse.statusCode).toBe(404);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('answers 404 for the old email endpoint when anonymous', async () => {
    flow.switchUser('');
    await flow.post('/api/trinkets/' + trinketId + '/email', body);
    expect(flow.lastResponse.statusCode).toBe(404);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('still creates a trinket', async () => {
    await flow.createTrinket();
    expect(flow.lastResponse.statusCode).toBe(200);
    expect(flow.lastResponse.body.data).toHaveProperty('shortCode');
  });

  it('still forks a trinket', async () => {
    await flow.forkTrinket(trinketId, { code: 'modified code' });
    expect(flow.lastResponse.statusCode).toBe(200);
    expect(flow.lastResponse.body.data).toHaveProperty('shortCode');
  });

  it('still serves the embedded trinket', async () => {
    await flow.getEmbeddedTrinket(trinketId, trinketLang);
    expect(flow.lastResponse.statusCode).toBe(200);
  });
});
