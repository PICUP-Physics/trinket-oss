// Site admins control, per LTI 1.1 key, whether launches are linked to existing student accounts by email.
const { JSDOM }   = require('jsdom');
const flow        = require('../../helpers/flow.cjs');
const defaults    = require('../../helpers/defaults');
const LtiConsumer = require('../../../lib/models/ltiConsumer');
const User        = require('../../../lib/models/user');

const ROUTE = '/admin/lti-registrations/lti11-email-linking';
const KEY   = 'trinket-key-1';
const CONFIRM_TEXT =
  "Turn this on only for a key used by an institution's LMS that verifies its users' email addresses. " +
  'Students launching with this key will be signed in to the existing trinket account with the same email. ' +
  'Instructor and admin accounts are not linked.';

async function seedKey(overrides) {
  const c = new LtiConsumer(Object.assign({ key: KEY, secret: 'do-not-show-me', name: 'Physics 101' }, overrides || {}));
  await c.save();
  return c;
}

const stored = (key) => new Promise((resolve, reject) =>
  LtiConsumer.findByKey(key || KEY, (err, c) => err ? reject(err) : resolve(c)));

const setLinking = (on, key) => flow.post(ROUTE, { key: key || KEY, on: on });

const succeeded = () => !!(flow.lastResponse.body && flow.lastResponse.body.ok === true);

beforeEach(() => {
  flow.cookies    = {};
  flow.activeUser = 'user';
});

describe('LTI 1.1 key email linking switch', () => {
  it('is off for a new key', async () => {
    await seedKey();
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('lets an admin turn linking on and off, and changes nothing else', async () => {
    const before = await seedKey({ ownerUserId: 'someone' });
    await flow.switchUser('admin');

    await setLinking(true);
    expect(succeeded()).toBe(true);
    expect(flow.lastResponse.body.linkAccountsByEmail).toBe(true);
    expect(JSON.stringify(flow.lastResponse.body)).not.toContain(before.secret);
    const after = await stored();
    expect(after.linkAccountsByEmail).toBe(true);
    expect([after.secret, after.name, after.ownerUserId]).toEqual([before.secret, before.name, 'someone']);

    await setLinking(false);
    expect(succeeded()).toBe(true);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  for (const who of ['user', '']) {
    it('is refused for ' + (who ? 'a signed-in user who is not an admin' : 'a signed-out visitor'), async () => {
      await seedKey();
      await flow.switchUser(who);
      await setLinking(true);
      expect(succeeded()).toBe(false);
      expect((await stored()).linkAccountsByEmail).toBe(false);
    });
  }

  it('is refused for the key\'s own owner when they are not an admin', async () => {
    await flow.switchUser('user');
    const owner = await User.findByLogin(defaults.user.email);
    await seedKey({ ownerUserId: owner.id });
    await setLinking(true);
    expect(succeeded()).toBe(false);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('fails for an unknown, missing, malformed or disabled key', async () => {
    await seedKey();
    await seedKey({ key: 'old-key', disabled: true });
    await flow.switchUser('admin');
    for (const body of [{ key: 'nope', on: true }, { on: true }, { key: { $ne: null }, on: true }, { key: 'old-key', on: true }]) {
      await flow.post(ROUTE, body);
      expect(succeeded()).toBe(false);
    }
    expect((await stored()).linkAccountsByEmail).toBe(false);
    expect((await stored('old-key')).linkAccountsByEmail).toBe(false);
  });

  it('fails when "on" is not a boolean', async () => {
    await seedKey({ linkAccountsByEmail: true });
    await flow.switchUser('admin');
    for (const value of ['yes', 'false', 0, undefined]) {
      await setLinking(value);
      expect(succeeded()).toBe(false);
      expect((await stored()).linkAccountsByEmail).toBe(true);
    }
  });
});

describe('LTI 1.1 keys on the LMS registrations page', () => {
  async function page() {
    await flow.switchUser('admin');
    await flow.get('/admin/lti-registrations');
    expect(flow.lastResponse.statusCode).toBe(200);
    return flow.lastResponse.text;
  }

  async function inBrowser({ confirmed = true } = {}) {
    const window = new JSDOM(await page(), { runScripts: 'outside-only' }).window;
    const calls = [];
    const asked = [];
    window.confirm = (message) => { asked.push(message); return confirmed; };
    window.fetch = (url, opts) => new Promise((resolve) => {
      calls.push({ url, body: JSON.parse(opts.body), reply: (json) => resolve({ ok: true, json: () => Promise.resolve(json) }) });
    });
    window.eval(Array.from(window.document.querySelectorAll('script'))
      .find((el) => el.textContent.includes('email-linking')).textContent);
    const row = window.document.querySelector('tr[data-key]');
    return { calls, asked, row, button: row.querySelector('.lti-linking-toggle') };
  }

  const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

  it('lists the keys in use with owner and state, and never a secret', async () => {
    await flow.switchUser('user');
    const owner = await User.findByLogin(defaults.user.email);
    await seedKey({ ownerUserId: owner.id });
    await seedKey({ key: 'trinket-key-2', name: '<b>two</b>', linkAccountsByEmail: true });
    await seedKey({ key: 'old-key', disabled: true });

    const html = await page();
    expect(html).toContain('LTI 1.1 keys');
    expect(html).toContain("should launch with their own key, or they'll get a second account.");
    expect(html).toContain('Physics 101');
    expect(html).toContain(defaults.user.email);
    expect(html).toMatch(/<tr data-key="trinket-key-1"[^>]*data-linking="off"/);
    expect(html).toMatch(/<tr data-key="trinket-key-2"[^>]*data-linking="on"/);
    expect(html).toContain('&lt;b&gt;two&lt;/b&gt;');
    expect(html).not.toContain('old-key');
    expect(html).not.toContain('do-not-show-me');
  });

  it('says so when there are no keys', async () => {
    expect(await page()).toContain('No LTI 1.1 keys.');
  });

  it('asks before turning linking on, then saves and shows the new state', async () => {
    await seedKey();
    const { calls, asked, row, button } = await inBrowser();

    button.click();
    expect(asked).toEqual([CONFIRM_TEXT]);
    expect(calls[0].url).toBe(ROUTE);
    expect(calls[0].body).toEqual({ key: KEY, on: true });
    calls[0].reply({ ok: true, linkAccountsByEmail: true });
    await settled();
    expect(button.textContent).toBe('Turn off');
    expect(row.querySelector('.lti-linking-state').textContent).toBe('On');

    button.click();
    expect(asked.length).toBe(1);   // turning off does not ask
    expect(calls[1].body).toEqual({ key: KEY, on: false });
    calls[1].reply({});
    await settled();
    expect(row.querySelector('[role="alert"]').textContent).toBe('Could not save. Try again.');
    expect(row.querySelector('.lti-linking-state').textContent).toBe('On');
  });

  it('sends nothing when turning linking on is not confirmed', async () => {
    await seedKey();
    const { calls, button } = await inBrowser({ confirmed: false });
    button.click();
    expect(calls.length).toBe(0);
  });
});
