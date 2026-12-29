// A first LTI launch that would create an account stops and asks: sign in to connect
// an account you already have, or continue with a separate one. Only the LMS signature
// check of the 1.3 launch is stubbed; everything else runs for real.
const crypto   = require('crypto');
const flow     = require('../../helpers/flow.cjs');
const defaults = require('../../helpers/defaults');
const config   = require('config');
const LtiConsumer     = require('../../../lib/models/ltiConsumer');
const LtiPlatform     = require('../../../lib/models/ltiPlatform');
const LtiUserIdentity = require('../../../lib/models/ltiUserIdentity');
const LtiResourceLink = require('../../../lib/models/ltiResourceLink');
const User      = require('../../../lib/models/user');
const ltiState  = require('../../../lib/util/ltiState');
const ltiVerify = require('../../../lib/util/ltiVerify');
const v         = require('../../../lib/util/lti11Verify');
const publicHostname = require('../../../lib/util/publicHostname');

let hadKey;
beforeAll(() => {
  hadKey = process.env.LTI_PRIVATE_KEY;
  if (!hadKey) {
    process.env.LTI_PRIVATE_KEY = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding:  { type: 'spki',  format: 'pem' }
    }).privateKey;
  }
});
afterAll(() => { if (!hadKey) delete process.env.LTI_PRIVATE_KEY; });

const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const HOST = 'http://localhost';
const rand = () => Math.random().toString(36).slice(2, 10);
const SAME = { 'sec-fetch-site': 'same-origin' };

// One browser: a cookie jar that keeps every cookie by name.
function browser(start) {
  const jar = Object.assign({}, start);
  return {
    jar,
    async send(method, path, payload, headers) {
      const server = await require('../../../app.js');
      await server.initialize().catch(() => {});   // starts the session cache; a no-op once started
      const res = await server.inject({
        method, url: HOST + path, payload,
        headers: Object.assign({
          accept: 'text/html',
          cookie: Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ')
        }, headers)
      });
      [].concat(res.headers['set-cookie'] || []).forEach((c) => {
        const m = /^([^=]+)=([^;]*)/.exec(c);
        if (/Max-Age=0/i.test(c)) delete jar[m[1]]; else jar[m[1]] = m[2];
      });
      return res;
    }
  };
}

// The cookies of a browser already signed in to trinket as one of the fixture users.
async function signedIn(name) {
  flow.cookies = {};
  await flow.switchUser(name);
  const jar = {};
  (flow.cookies[name] || []).forEach((c) => {
    const m = /^([^=]+)=([^;]*)/.exec(c);
    jar[m[1]] = m[2];
  });
  return jar;
}

async function newKey(fields) {
  const consumer = new LtiConsumer(Object.assign({
    key: 'ca-' + rand(), secret: 'shhh-' + rand(), name: 'Fall Canvas'
  }, fields));
  await consumer.save();
  return consumer;
}

function launch11(consumer, sub, email, extra) {
  const url = v.launchUrlFromRequest(
    { headers: { host: 'localhost' }, info: { hostname: 'localhost' }, path: '/lti11/launch' },
    config.app.url, publicHostname.resolve);
  const p = Object.assign({
    lti_message_type: 'basic-lti-launch-request', lti_version: 'LTI-1p0',
    resource_link_id: 'rl-' + rand(), user_id: sub, roles: 'Learner',
    lis_person_name_full: 'Launch Person',
    oauth_consumer_key: consumer.key, oauth_nonce: 'n-' + rand() + rand(),
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0'
  }, email ? { lis_person_contact_email_primary: email } : {}, extra);
  p.oauth_signature = v.sign('POST', url, p, consumer.secret);
  return p;
}

const identityOf = (consumer, sub) => LtiUserIdentity.findByIssSub('lti11:' + consumer.key, sub);
const field = (res, name) => {
  const m = new RegExp('name="' + name + '" value="([^"]*)"').exec(res.payload);
  return m && m[1];
};
const freshEmail = () => 'new-' + rand() + '@example.edu';

// Launch as a new LMS person and return the page's token.
async function ask(b, consumer, sub, email, extra) {
  const res = await b.send('POST', '/lti11/launch', launch11(consumer, sub, email, extra));
  expect(res.statusCode, res.payload.slice(0, 200)).toBe(200);
  const token = field(res, 'launch');
  expect(token).toBeTruthy();
  return { res, token };
}

// From the choice page through to the confirmation page.
async function toConfirm(b, token) {
  const start = await b.send('POST', '/lti/account/start', { launch: token }, SAME);
  expect(start.headers.location).toBe('/lti/account/connect');
  return b.send('GET', '/lti/account/connect');
}

describe('the choice on a first launch', () => {
  it('asks before creating an account, and creates nothing', async () => {
    const consumer = await newKey(), sub = 'u-' + rand(), email = freshEmail();
    const b = browser();
    const { res } = await ask(b, consumer, sub, email);
    expect(res.payload).toContain('Fall Canvas');
    expect(res.payload).toContain(email);
    expect(await identityOf(consumer, sub)).toBeFalsy();
    expect(await User.findByLogin(email)).toBeFalsy();
  });

  it('looks the same whether or not an account has that email', async () => {
    const consumer = await newKey();
    await signedIn('user');
    const known   = await ask(browser(), consumer, 'u-' + rand(), defaults.user.email);
    const other   = freshEmail();
    const unknown = await ask(browser(), consumer, 'u-' + rand(), other);
    const plain = (r, email) => r.res.payload.split(r.token).join('T').split(email).join('E')
      .replace(/[A-Za-z0-9_-]{16}(?=['"])/g, 'R');
    expect(plain(known, defaults.user.email)).toBe(plain(unknown, other));
  });

  it('keeps the launch out of every URL and out of caches', async () => {
    const { res, token } = await ask(browser(), await newKey(), 'u-' + rand(), freshEmail());
    expect(res.payload).not.toMatch(/(href|action)="[^"]*\?[^"]*(launch|token)=/);
    expect(res.payload.split(token).length - 1).toBe(2);   // one hidden field per form
    expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('does not ask when the launch carries no email', async () => {
    const consumer = await newKey(), sub = 'u-' + rand();
    const res = await browser().send('POST', '/lti11/launch', launch11(consumer, sub, null));
    expect(res.statusCode).toBe(302);
    expect(await identityOf(consumer, sub)).toBeTruthy();
  });

  it('does not ask someone who has launched before, or whom email linking covers', async () => {
    await signedIn('user');
    const consumer = await newKey({ linkAccountsByEmail: true }), sub = 'u-' + rand();
    const b = browser();
    for (let i = 0; i < 2; i++) {
      const res = await b.send('POST', '/lti11/launch', launch11(consumer, sub, defaults.user.email));
      expect(res.statusCode).toBe(302);
    }
  });
});

describe('continuing with a separate account', () => {
  it('creates the account and finishes the launch', async () => {
    const owner = await signedIn('user');
    const course = await (async () => {
      await flow.createCourse({ name: 'Connect ' + rand() });
      return flow.lastResponse.body.course;
    })();
    expect(owner).toBeTruthy();
    const consumer = await newKey(), sub = 'u-' + rand(), email = freshEmail();
    const b = browser();
    // The instructor's link is already set up.
    const link = { platformId: 'lti11:' + consumer.key, resourceLinkId: 'rl-' + rand(), courseId: course.id, targetType: 'course' };
    await new LtiResourceLink(link).save();
    const { token } = await ask(b, consumer, sub, email, { resource_link_id: link.resourceLinkId });
    const res = await b.send('POST', '/lti/account/continue', { launch: token }, SAME);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain('/courses/' + course.slug);
    const identity = await identityOf(consumer, sub);
    const user = await User.findById(identity.userId);
    expect(user.email).toBe(email);
  });

  it('works once', async () => {
    const consumer = await newKey(), b = browser();
    const { token } = await ask(b, consumer, 'u-' + rand(), freshEmail());
    expect((await b.send('POST', '/lti/account/continue', { launch: token }, SAME)).statusCode).toBe(302);
    expect((await b.send('POST', '/lti/account/continue', { launch: token }, SAME)).statusCode).toBe(403);
  });

  it('refuses a request from another site, a request of unknown origin and an altered launch', async () => {
    const consumer = await newKey(), sub = 'u-' + rand(), b = browser();
    const { token } = await ask(b, consumer, sub, freshEmail());
    const bad = [
      [token, { 'sec-fetch-site': 'cross-site' }],
      [token, { origin: 'https://evil.example' }],
      [token, {}],
      [token.slice(0, -4) + 'AAAA', SAME],
      ['', SAME]
    ];
    for (const [t, headers] of bad) {
      expect((await b.send('POST', '/lti/account/continue', { launch: t }, headers)).statusCode).toBe(403);
    }
    expect(await identityOf(consumer, sub)).toBeFalsy();
  });

  it('stops when the key was disabled in the meantime', async () => {
    const consumer = await newKey(), sub = 'u-' + rand(), b = browser();
    const { token } = await ask(b, consumer, sub, freshEmail());
    await LtiConsumer.findByIdAndUpdate(consumer.id, { $set: { disabled: true } });
    const res = await b.send('POST', '/lti/account/continue', { launch: token }, SAME);
    expect(res.headers.location).toBe('/login');   // how a page answers 401
    expect(await identityOf(consumer, sub)).toBeFalsy();
  });
});

describe('connecting an existing account', () => {
  it('sends a signed-out person to sign in and back', async () => {
    const b = browser();
    const { token } = await ask(b, await newKey(), 'u-' + rand(), defaults.user.email);
    const res = await toConfirm(b, token);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  it('names the connection and the account, connects on confirmation, and the launch then uses it', async () => {
    const b = browser(await signedIn('user'));
    const me = await User.findByLogin(defaults.user.email);
    const consumer = await newKey(), sub = 'u-' + rand();
    const { token } = await ask(b, consumer, sub, defaults.user.email);

    const page = await toConfirm(b, token);
    expect(page.statusCode).toBe(200);
    expect(page.payload).toContain('Fall Canvas');
    expect(page.payload).toContain('Launch Person');
    expect(page.payload).toContain(me.username);
    expect(await identityOf(consumer, sub)).toBeFalsy();   // looking is not connecting

    const done = await b.send('POST', '/lti/account/connect', { check: field(page, 'check') }, SAME);
    expect(done.statusCode, done.payload.slice(0, 200)).toBe(200);
    expect(String((await identityOf(consumer, sub)).userId)).toBe(String(me.id));

    const res = await b.send('POST', '/lti/account/continue', { launch: token }, SAME);
    expect(res.statusCode).toBe(302);
    expect(String((await identityOf(consumer, sub)).userId)).toBe(String(me.id));
  });

  it('refuses an account whose email is not the one the LMS sent', async () => {
    const b = browser(await signedIn('user'));
    const consumer = await newKey(), sub = 'u-' + rand();
    const { token } = await ask(b, consumer, sub, freshEmail());
    const page = await toConfirm(b, token);
    expect(page.statusCode).toBe(403);
    expect(field(page, 'check')).toBeFalsy();
    await b.send('POST', '/lti/account/connect', { check: 'x' }, SAME);
    expect(await identityOf(consumer, sub)).toBeFalsy();
  });

  it('leaves out site admins', async () => {
    const b = browser(await signedIn('admin'));
    const consumer = await newKey(), sub = 'u-' + rand();
    const { token } = await ask(b, consumer, sub, defaults.admin.email);
    expect((await toConfirm(b, token)).statusCode).toBe(403);
    expect(await identityOf(consumer, sub)).toBeFalsy();
  });

  it('completes only in the browser that made the launch', async () => {
    const consumer = await newKey(), sub = 'u-' + rand();
    const attacker = browser();
    const { token } = await ask(attacker, consumer, sub, defaults.user.email);
    const victim = browser(await signedIn('user'));

    // another site cannot start it in the victim's browser
    expect((await victim.send('POST', '/lti/account/start', { launch: token },
      { 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    // and the address alone does nothing
    expect((await victim.send('GET', '/lti/account/connect')).statusCode).toBe(403);
    expect((await victim.send('POST', '/lti/account/connect', { check: 'x' }, SAME)).statusCode).toBe(403);
    expect(await identityOf(consumer, sub)).toBeFalsy();
  });

  it('refuses a confirmation sent from another site or without the page\'s own value', async () => {
    const b = browser(await signedIn('user'));
    const consumer = await newKey(), sub = 'u-' + rand();
    const { token } = await ask(b, consumer, sub, defaults.user.email);
    const check = field(await toConfirm(b, token), 'check');
    expect((await b.send('POST', '/lti/account/connect', { check }, { 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await b.send('POST', '/lti/account/connect', {}, SAME)).statusCode).toBe(403);
    expect(await identityOf(consumer, sub)).toBeFalsy();
  });

  it('does not move an LMS person who already has an account', async () => {
    const b = browser(await signedIn('user'));
    const consumer = await newKey(), sub = 'u-' + rand();
    const { token } = await ask(b, consumer, sub, defaults.user.email);
    const check = field(await toConfirm(b, token), 'check');
    await browser().send('POST', '/lti/account/continue', { launch: token }, SAME);   // separate account wins
    const before = (await identityOf(consumer, sub)).userId;
    expect((await b.send('POST', '/lti/account/connect', { check }, SAME)).statusCode).toBe(409);
    expect((await identityOf(consumer, sub)).userId).toBe(before);
  });

  it('keeps its cookie away from scripts and other sites', async () => {
    const b = browser();
    const { token } = await ask(b, await newKey(), 'u-' + rand(), freshEmail());
    const res = await b.send('POST', '/lti/account/start', { launch: token }, SAME);
    const cookie = [].concat(res.headers['set-cookie']).find((c) => c.startsWith('lti-connect='));
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/lti\/account/);
  });
});

describe('LTI 1.3 and the picker', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  async function launch13(b, sub, email, extra) {
    const iss = 'https://lms-' + rand() + '.test', cid = 'c-' + rand(), nonce = 'n-' + rand() + rand();
    await new LtiPlatform({
      issuer: iss, clientId: cid, authLoginUrl: iss + '/auth', jwksUrl: iss + '/jwks',
      deploymentIds: ['d1'], status: 'active', name: 'Spring Moodle'
    }).save();
    const claims = Object.assign({ iss, sub, nonce, email, name: 'Launch Person' }, {
      [LTI + 'deployment_id']: 'd1', [LTI + 'message_type']: 'LtiResourceLinkRequest',
      [LTI + 'version']: '1.3.0', [LTI + 'custom']: {}, [LTI + 'resource_link']: { id: 'rl-' + rand() },
      [LTI + 'roles']: ['http://purl.imsglobal.org/vocab/lis/v2/membership#Learner']
    }, extra);
    vi.spyOn(ltiVerify, 'verifyLaunchToken').mockImplementation(() => Promise.resolve(claims));
    const res = await b.send('POST', '/lti/launch', {
      state: ltiState.sign({ nonce, iss, clientId: cid, target: config.url }), id_token: 'stub.jwt.token'
    });
    return { res, iss };
  }

  it('asks, connects and continues a 1.3 launch', async () => {
    const b = browser(await signedIn('user'));
    const me = await User.findByLogin(defaults.user.email);
    const sub = 's-' + rand();
    const { res, iss } = await launch13(b, sub, defaults.user.email);
    expect(res.statusCode).toBe(200);
    expect(res.payload).toContain('Spring Moodle');
    const token = field(res, 'launch');
    const check = field(await toConfirm(b, token), 'check');
    expect((await b.send('POST', '/lti/account/connect', { check }, SAME)).statusCode).toBe(200);
    expect((await b.send('POST', '/lti/account/continue', { launch: token }, SAME)).statusCode).toBe(302);
    expect(String((await LtiUserIdentity.findByIssSub(iss, sub)).userId)).toBe(String(me.id));
  });

  it('goes on to the picker after the choice, on 1.3 and 1.1', async () => {
    const DL = 'https://purl.imsglobal.org/spec/lti-dl/claim/deep_linking_settings';
    const b13 = browser();
    const { res } = await launch13(b13, 's-' + rand(), freshEmail(), {
      [LTI + 'message_type']: 'LtiDeepLinkingRequest', [DL]: { deep_link_return_url: 'https://lms.test/return' }
    });
    const on13 = await b13.send('POST', '/lti/account/continue', { launch: field(res, 'launch') }, SAME);
    expect(on13.headers.location).toMatch(/^\/lti\/deep-link\?ctx=/);

    const b11 = browser();
    const { token } = await ask(b11, await newKey(), 'u-' + rand(), freshEmail(), {
      lti_message_type: 'ContentItemSelectionRequest', content_item_return_url: 'https://lms.test/return'
    });
    const on11 = await b11.send('POST', '/lti/account/continue', { launch: token }, SAME);
    expect(on11.headers.location).toMatch(/^\/lti\/deep-link\?ctx=/);
  });
});
