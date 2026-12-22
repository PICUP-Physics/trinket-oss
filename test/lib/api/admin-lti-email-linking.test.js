// Site admins control, per LMS platform, whether launches are linked to existing accounts by email.
const { JSDOM }   = require('jsdom');
const flow        = require('../../helpers/flow.cjs');
const LtiPlatform = require('../../../lib/models/ltiPlatform');

const ROUTE    = '/admin/lti-registrations/email-linking';
const ACTIVATE = '/admin/lti-registrations/activate';
const ISS      = 'https://canvas.test';
const CID      = 'client-abc';

async function seedPlatform(overrides) {
  const p = new LtiPlatform(Object.assign({
    issuer: ISS, clientId: CID,
    authLoginUrl: ISS + '/api/lti/authorize_redirect',
    jwksUrl: ISS + '/api/lti/security/jwks',
    status: 'active', name: 'Test Canvas', productFamily: 'canvas'
  }, overrides || {}));
  await p.save();
  return p;
}

function stored(issuer) {
  return new Promise((resolve, reject) =>
    LtiPlatform.findByIssuer(issuer || ISS, CID, (err, p) => err ? reject(err) : resolve(p)));
}

function setLinking(on, issuer) {
  return flow.post(ROUTE, { issuer: issuer || ISS, clientId: CID, on: on });
}

function succeeded() {
  const body = flow.lastResponse.body;
  return !!(body && body.ok === true);
}

beforeEach(() => {
  flow.cookies    = {};
  flow.activeUser = 'user';
});

describe('LMS email linking switch', () => {
  it('lets an admin turn linking on and off for an active platform', async () => {
    await seedPlatform();
    await flow.switchUser('admin');

    await setLinking(true);
    expect(flow.lastResponse.statusCode).toBe(200);
    expect(flow.lastResponse.body.ok).toBe(true);
    expect(flow.lastResponse.body.linkAccountsByEmail).toBe(true);
    expect((await stored()).linkAccountsByEmail).toBe(true);

    await setLinking(false);
    expect(flow.lastResponse.statusCode).toBe(200);
    expect(flow.lastResponse.body.linkAccountsByEmail).toBe(false);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('is refused for a signed-in user who is not an admin', async () => {
    await seedPlatform();
    await flow.switchUser('user');

    await setLinking(true);
    expect(succeeded()).toBe(false);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('is refused for a signed-out visitor', async () => {
    await seedPlatform();
    await flow.switchUser('');

    await setLinking(true);
    expect(succeeded()).toBe(false);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('fails for an unknown issuer', async () => {
    await seedPlatform();
    await flow.switchUser('admin');

    await setLinking(true, 'https://unknown.test');
    expect(succeeded()).toBe(false);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('fails without a client id rather than picking a platform by issuer alone', async () => {
    await seedPlatform();
    await flow.switchUser('admin');

    await flow.post(ROUTE, { issuer: ISS, on: true });
    expect(succeeded()).toBe(false);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('fails for a pending platform', async () => {
    await seedPlatform({ status: 'pending' });
    await flow.switchUser('admin');

    await setLinking(true);
    expect(succeeded()).toBe(false);
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });

  it('fails when "on" is not a boolean', async () => {
    await seedPlatform({ linkAccountsByEmail: true });
    await flow.switchUser('admin');

    for (const value of ['yes', 'false', 0, undefined]) {
      await setLinking(value);
      expect(succeeded()).toBe(false);
      expect((await stored()).linkAccountsByEmail).toBe(true);
    }
  });
});

describe('Approving a pending LMS platform', () => {
  it('turns linking on when the admin asks for it', async () => {
    await seedPlatform({ status: 'pending' });
    await flow.switchUser('admin');

    await flow.post(ACTIVATE, { issuer: ISS, clientId: CID, action: 'approve', linkAccountsByEmail: true });
    expect(succeeded()).toBe(true);
    const p = await stored();
    expect(p.status).toBe('active');
    expect(p.linkAccountsByEmail).toBe(true);
  });

  it('leaves linking off otherwise', async () => {
    await seedPlatform({ status: 'pending' });
    await flow.switchUser('admin');

    await flow.post(ACTIVATE, { issuer: ISS, clientId: CID, action: 'approve' });
    expect(succeeded()).toBe(true);
    const p = await stored();
    expect(p.status).toBe('active');
    expect(p.linkAccountsByEmail).toBe(false);
  });

  it('does not change linking on a platform that is already active', async () => {
    await seedPlatform();
    await flow.switchUser('admin');

    await flow.post(ACTIVATE, { issuer: ISS, clientId: CID, action: 'approve', linkAccountsByEmail: true });
    expect((await stored()).linkAccountsByEmail).toBe(false);
  });
});

describe('LMS registrations admin page', () => {
  async function page() {
    await flow.switchUser('admin');
    await flow.get('/admin/lti-registrations');
    expect(flow.lastResponse.statusCode).toBe(200);
    return flow.lastResponse.text;
  }

  it('lists active platforms with their linking state', async () => {
    await seedPlatform({ initiatedByEmail: 'teacher@example.edu' });
    await seedPlatform({ issuer: 'https://moodle.test', linkAccountsByEmail: true, productFamily: 'moodle' });

    const html = await page();
    expect(html).toContain('Active LMS connections');
    expect(html).toContain(ISS);
    expect(html).toContain('teacher@example.edu');
    expect(html).toMatch(/<tr data-issuer="https:\/\/canvas\.test"[^>]*data-linking="off"/);
    expect(html).toMatch(/<tr data-issuer="https:\/\/moodle\.test"[^>]*data-linking="on"/);
  });

  it('says so when there are no active connections', async () => {
    const html = await page();
    expect(html).toContain('No active LMS connections.');
  });

  it('offers the linking checkbox, unchecked, on pending platforms', async () => {
    await seedPlatform({ status: 'pending' });

    const html = await page();
    expect(html).toContain('Link existing accounts by email');
    expect(html).toMatch(/<input type="checkbox" class="lti-link-email" autocomplete="off"\s*>/);
  });

  it('escapes platform values', async () => {
    await seedPlatform({ productFamily: '<b>lms</b>' });

    const html = await page();
    expect(html).not.toContain('<b>lms</b>');
    expect(html).toContain('&lt;b&gt;lms&lt;/b&gt;');
  });

  // Runs the page's own script against the rendered markup, with the network stubbed.
  async function inBrowser({ confirmed = true } = {}) {
    const html = await page();
    const window = new JSDOM(html, { runScripts: 'outside-only' }).window;
    const calls = [];
    const asked = [];
    window.confirm = (message) => { asked.push(message); return confirmed; };
    window.fetch = (url, opts) => new Promise((resolve, reject) => {
      calls.push({ url, body: JSON.parse(opts.body),
        fail: () => reject(new TypeError('Failed to fetch')),
        reply: (json) => resolve({ ok: true, json: () => Promise.resolve(json) }) });
    });
    const script = Array.from(window.document.querySelectorAll('script'))
      .find((el) => el.textContent.includes('email-linking'));
    window.eval(script.textContent);
    return { document: window.document, calls, asked };
  }

  const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

  it('shows saving, success and failure on the linking button', async () => {
    await seedPlatform();
    const { document, calls, asked } = await inBrowser();
    const row    = document.querySelector('tr[data-linking]');
    const button = row.querySelector('.lti-linking-toggle');
    const state  = row.querySelector('.lti-linking-state');

    button.click();
    expect(asked).toEqual([
      "Turn this on only for an LMS run by an institution that verifies its users' email addresses. " +
      'People launching from this LMS will be signed in to the existing trinket account with the same email.'
    ]);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Saving…');
    expect(calls[0].url).toBe(ROUTE);
    expect(calls[0].body).toEqual({ issuer: ISS, clientId: CID, on: true });

    calls[0].reply({ ok: true, linkAccountsByEmail: true });
    await settled();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Turn off');
    expect(state.textContent).toBe('On');
    expect(row.dataset.linking).toBe('on');

    button.click();
    expect(asked.length).toBe(1);   // turning off does not ask
    calls[1].reply({ message: 'no' });
    await settled();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Turn off');
    expect(state.textContent).toBe('On');
    expect(row.textContent).toContain('Could not save. Try again.');
  });

  it('sends nothing when turning linking on is not confirmed', async () => {
    await seedPlatform();
    const { document, calls } = await inBrowser({ confirmed: false });

    document.querySelector('.lti-linking-toggle').click();
    expect(calls.length).toBe(0);
  });

  it('sends the checkbox with Approve and recovers from a failed save', async () => {
    await seedPlatform({ status: 'pending' });
    const { document, calls } = await inBrowser();
    const approve = document.querySelector('.lti-approve');
    const reject  = document.querySelector('.lti-reject');
    document.querySelector('.lti-link-email').checked = true;

    approve.click();
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    expect(approve.textContent).toBe('Saving…');
    expect(calls[0].body).toEqual({ issuer: ISS, clientId: CID, action: 'approve', linkAccountsByEmail: true });

    calls[0].reply({});
    await settled();
    expect(approve.disabled).toBe(false);
    expect(approve.textContent).toBe('Approve');
    expect(document.body.textContent).toContain('Could not save. Try again.');
  });

  const CONFIRM_TEXT =
    "Turn this on only for an LMS run by an institution that verifies its users' email addresses. " +
    'People launching from this LMS will be signed in to the existing trinket account with the same email.';

  it('asks before approving with linking ticked, and does nothing if refused', async () => {
    await seedPlatform({ status: 'pending' });
    const { document, calls, asked } = await inBrowser({ confirmed: false });
    const box     = document.querySelector('.lti-link-email');
    const approve = document.querySelector('.lti-approve');
    box.checked = true;

    approve.click();
    expect(asked).toEqual([CONFIRM_TEXT]);
    expect(calls.length).toBe(0);
    expect(approve.disabled).toBe(false);
    expect(approve.textContent).toBe('Approve');
    expect(document.querySelector('.lti-reject').disabled).toBe(false);
    expect(box.disabled).toBe(false);
    expect(box.checked).toBe(true);
  });

  it('approves with linking once confirmed', async () => {
    await seedPlatform({ status: 'pending' });
    const { document, calls, asked } = await inBrowser();
    document.querySelector('.lti-link-email').checked = true;

    document.querySelector('.lti-approve').click();
    expect(asked).toEqual([CONFIRM_TEXT]);
    expect(calls[0].body.linkAccountsByEmail).toBe(true);
  });

  it('approves without asking when linking is not ticked', async () => {
    await seedPlatform({ status: 'pending' });
    const { document, calls, asked } = await inBrowser();

    document.querySelector('.lti-approve').click();
    expect(asked).toEqual([]);
    expect(calls[0].body.linkAccountsByEmail).toBe(false);
  });

  async function expectAnnouncedFailure(row, button, calls) {
    button.click();
    calls[0].reply({});
    await settled();
    const alert = row.querySelector('[role="alert"]');
    expect(alert.textContent).toBe('Could not save. Try again.');

    button.click();
    expect(alert.textContent).toBe('');   // cleared as the next attempt starts
    calls[1].reply({ ok: true, linkAccountsByEmail: true });
    await settled();
    expect(alert.textContent).toBe('');
  }

  it('announces a failed save on an active connection', async () => {
    await seedPlatform();
    const { document, calls } = await inBrowser();
    const row = document.querySelector('tr[data-linking]');
    await expectAnnouncedFailure(row, row.querySelector('.lti-linking-toggle'), calls);
  });

  it('announces a failed save on a pending registration', async () => {
    await seedPlatform({ status: 'pending' });
    const { document, calls } = await inBrowser();
    const row = document.querySelector('.lti-approve').closest('tr');
    await expectAnnouncedFailure(row, row.querySelector('.lti-reject'), calls);
  });

  it('keeps the browser from restoring control state after a reload', async () => {
    await seedPlatform({ status: 'pending' });
    await seedPlatform({ issuer: 'https://moodle.test' });
    const document = new JSDOM(await page()).window.document;

    const controls = Array.from(document.querySelectorAll('#lti-registrations table input, #lti-registrations table button'));
    expect(controls.length).toBe(4);   // checkbox, Approve, Reject, linking switch
    for (const control of controls) {
      expect(control.getAttribute('autocomplete')).toBe('off');
    }
  });

  it('turns linking off', async () => {
    await seedPlatform({ linkAccountsByEmail: true });
    const { document, calls } = await inBrowser();
    const row    = document.querySelector('tr[data-linking]');
    const button = row.querySelector('.lti-linking-toggle');

    button.click();
    expect(calls[0].body).toEqual({ issuer: ISS, clientId: CID, on: false });
    calls[0].reply({ ok: true, linkAccountsByEmail: false });
    await settled();
    expect(row.querySelector('.lti-linking-state').textContent).toBe('Off');
    expect(row.dataset.linking).toBe('off');
    expect(button.textContent).toBe('Turn on');
    expect(button.disabled).toBe(false);
  });

  it('recovers when the request itself fails', async () => {
    await seedPlatform({ linkAccountsByEmail: true });
    const { document, calls } = await inBrowser();
    const row    = document.querySelector('tr[data-linking]');
    const button = row.querySelector('.lti-linking-toggle');

    button.click();
    calls[0].fail();
    await settled();
    expect(row.querySelector('[role="alert"]').textContent).toBe('Could not save. Try again.');
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('Turn off');
    expect(row.querySelector('.lti-linking-state').textContent).toBe('On');
    expect(row.dataset.linking).toBe('on');
  });
});
