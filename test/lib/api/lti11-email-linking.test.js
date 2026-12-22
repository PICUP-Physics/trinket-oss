// Which account a signed LTI 1.1 launch lands on when its email matches an
// existing one: the consumer key's owner is linked, a key with no owner is not.
const flow     = require('../../helpers/flow.cjs');
const defaults = require('../../helpers/defaults');
const config   = require('config');
const LtiConsumer     = require('../../../lib/models/ltiConsumer');
const LtiUserIdentity = require('../../../lib/models/ltiUserIdentity');
const User     = require('../../../lib/models/user');
const v        = require('../../../lib/util/lti11Verify');
const publicHostname = require('../../../lib/util/publicHostname');

const AUTHORITY = 'localhost';
const LAUNCH = '/lti11/launch';
const serverUrl = (path) => v.launchUrlFromRequest(
  { headers: { host: AUTHORITY }, info: { hostname: AUTHORITY }, path },
  config.app.url, publicHostname.resolve);

function signedLaunch(consumer, extra) {
  const p = Object.assign({
    lti_message_type: 'basic-lti-launch-request',
    lti_version: 'LTI-1p0',
    resource_link_id: 'rl-link-1',
    oauth_consumer_key: consumer.key,
    oauth_nonce: 'ln-' + Math.random().toString(36).slice(2),
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_version: '1.0'
  }, extra || {});
  p.oauth_signature = v.sign('POST', serverUrl(LAUNCH), p, consumer.secret);
  return p;
}

async function fixtureUser(name) {
  await flow.switchUser(name);
  return User.findByLogin(defaults[name].email);
}

// Launches with the given email and returns the account the LMS identity is linked to.
async function launchedUser(ownerUserId, email) {
  const consumer = new LtiConsumer({
    key: 'ln-' + Math.random().toString(36).slice(2, 10),
    secret: 'shhh-' + Math.random().toString(36).slice(2),
    name: 'linking test',
    ownerUserId: ownerUserId
  });
  await consumer.save();

  const userId = 'u-' + Math.random().toString(36).slice(2, 8);
  flow.cookies = {};
  await flow._inject('POST', 'http://' + AUTHORITY + LAUNCH, signedLaunch(consumer, {
    user_id: userId,
    roles: 'Learner',
    lis_person_contact_email_primary: email,
    lis_person_name_full: 'Link Test'
  }));
  expect(flow.lastResponse.statusCode).toBe(302);

  const identity = await LtiUserIdentity.findByIssSub('lti11:' + consumer.key, userId);
  return User.findById(identity.userId);
}

describe('LTI 1.1 launch → linking by email', () => {
  beforeEach(() => { flow.cookies = {}; });

  it('gives a launch through an unowned key its own account, not the admin\'s', async () => {
    const admin = await fixtureUser('admin');
    const user = await launchedUser(undefined, defaults.admin.email);
    expect(String(user.id)).not.toBe(String(admin.id));
    expect(user.hasRole('admin')).toBe(false);
  });

  it('links the owner of the key to their existing account', async () => {
    const owner = await fixtureUser('user');
    const user = await launchedUser(owner.id, defaults.user.email);
    expect(String(user.id)).toBe(String(owner.id));
  });
});
