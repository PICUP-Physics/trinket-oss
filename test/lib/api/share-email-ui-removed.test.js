const fs     = require('fs');
const path   = require('path');
const flow   = require('../../helpers/flow.cjs');
const config = require('config');

const root = path.join(__dirname, '..', '..', '..');

beforeEach(() => {
  flow.cookies = {};
});

describe('Share by email UI and client code have been removed', () => {
  let trinketId, trinketLang;
  let pythonWasEnabled;

  beforeEach(async () => {
    pythonWasEnabled = config.features.trinkets.python;
    config.features.trinkets.python = true;

    await flow.switchUser('user');
    await flow.createTrinket();
    trinketId   = flow.lastResponse.body.data.id;
    trinketLang = flow.lastResponse.body.data.lang;
  });

  afterEach(() => {
    config.features.trinkets.python = pythonWasEnabled;
  });

  const gone = ['emailModal', 'sharing.email', 'submitEmailForm', 'share-yourname'];

  it('renders the embed and library pages without the email entry or dialog', async () => {
    const mail = config.app.mail;
    const hadFrom = Object.prototype.hasOwnProperty.call(mail, 'from');
    const hadKey  = Object.prototype.hasOwnProperty.call(mail, 'key');
    const origFrom = mail.from;
    const origKey  = mail.key;
    try {
      // make emailEnabled true so mail-dependent markup would render
      mail.from = 'test@example.com';
      mail.key  = 'test-key';

      await flow.getEmbeddedTrinket(trinketId, trinketLang);
      expect(flow.lastResponse.statusCode).toBe(200);
      const embedHtml = flow.lastResponse.text || '';
      expect(embedHtml.length).toBeGreaterThan(0);
      gone.forEach(s => expect(embedHtml).not.toContain(s));
      expect(embedHtml).toContain('data-action="sharing.share"');
      expect(embedHtml).toContain('data-action="sharing.embed"');

      await flow.get('/library/trinkets/' + trinketId);
      expect(flow.lastResponse.statusCode).toBe(200);
      const libHtml = flow.lastResponse.text || '';
      expect(libHtml.length).toBeGreaterThan(0);
      gone.forEach(s => expect(libHtml).not.toContain(s));
    } finally {
      if (hadFrom) mail.from = origFrom; else delete mail.from;
      if (hadKey)  mail.key  = origKey;  else delete mail.key;
    }
  });

  it('has no email code left in the client source files', () => {
    const langs = ['java', 'python3', 'R', 'blocks', 'glowscript-blocks', 'glowscript', 'python', 'pygame'];
    const files = ['public/js/embed/embed.js', 'public/js/library/trinkets/detail/detail-controller.js', 'public/js/library/trinkets/detail/detail.html']
      .concat(langs.map(l => 'public/js/embed/' + l + '.js'));
    const names = ['sharing.email', 'emailModal', 'onSendEmailClick', 'emailToken'];
    files.forEach(f => {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      names.forEach(n => expect(src, f + ' contains ' + n).not.toContain(n));
    });
  });
});
