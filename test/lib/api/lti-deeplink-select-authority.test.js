// The picker's selection: only a course the signed-in user manages is returned to
// the LMS, and choosing one connects it to the LMS course the picker was opened
// from. Both LTI versions, through the real routes with real courses.
//
// For 1.3 only the JWT signature check is stubbed (ltiVerify.verifyLaunchToken).
const flow     = require('../../helpers/flow.cjs');
const config   = require('config');
const crypto   = require('crypto');
const defaults = require('../../helpers/defaults');
const LtiConsumer         = require('../../../lib/models/ltiConsumer');
const LtiPlatform         = require('../../../lib/models/ltiPlatform');
const LtiCourseConnection = require('../../../lib/models/ltiCourseConnection');
const LtiResourceLink     = require('../../../lib/models/ltiResourceLink');
const User      = require('../../../lib/models/user');
const ltiState  = require('../../../lib/util/ltiState');
const ltiVerify = require('../../../lib/util/ltiVerify');
const v         = require('../../../lib/util/lti11Verify');
const publicHostname = require('../../../lib/util/publicHostname');

const AUTHORITY = 'localhost';
const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const DL  = 'https://purl.imsglobal.org/spec/lti-dl/claim/';
const ISS = 'https://select-authority.test';
const DEP = 'deployment-1';
const RETURN = ISS + '/courses/1/deep_linking_response';
const REFUSAL = 'You can only add a course you own or manage.';
const uid = () => Math.random().toString(36).slice(2, 10);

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

beforeEach(() => { flow.cookies = {}; flow.activeUser = 'user'; });
afterEach(() => vi.restoreAllMocks());

// A real course owned by the given fixture user, leaving no session behind.
async function ownedCourse(who) {
  await flow.switchUser(who || 'user');
  await flow.createCourse({ name: 'Picked ' + uid() });
  const course = flow.lastResponse.body.course;
  flow.cookies = {};
  flow.activeUser = 'user';
  return course;
}

const connectionsFor = (courseId) => LtiCourseConnection.model.countDocuments({ courseId: String(courseId) });

async function seedPlatform() {
  const platform = new LtiPlatform({
    issuer: ISS, clientId: 'client-' + uid(),
    authLoginUrl: ISS + '/api/lti/authorize_redirect',
    jwksUrl: ISS + '/api/lti/security/jwks',
    deploymentIds: [DEP], status: 'active', linkAccountsByEmail: true,
    name: 'Test Canvas select', productFamily: 'canvas'
  });
  await platform.save();
  return platform;
}

async function launch13(platform, claimsFor) {
  flow.cookies = {};
  flow.activeUser = 'user';
  const nonce = 'n-' + uid();
  const target = config.url + '/lti/launch';
  const state = ltiState.sign({ nonce, iss: ISS, clientId: platform.clientId, target });
  const claims = Object.assign({ iss: ISS, nonce }, claimsFor.identity);
  claims[LTI + 'deployment_id'] = DEP;
  claims[LTI + 'version']       = '1.3.0';
  Object.keys(claimsFor.lti).forEach((k) => { claims[k] = claimsFor.lti[k]; });
  vi.spyOn(ltiVerify, 'verifyLaunchToken').mockImplementation(() => Promise.resolve(claims));
  await flow._inject('POST', 'http://localhost/lti/launch', { state, id_token: 'stub.jwt.token' });
  return flow.lastResponse;
}

// The course owner opens the picker from the LMS course `contextId`. Leaves the
// launch session in the cookie jar.
async function openPicker13(platform, contextId) {
  const lti = {};
  lti[LTI + 'message_type'] = 'LtiDeepLinkingRequest';
  lti[LTI + 'roles'] = ['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor'];
  lti[LTI + 'tool_platform'] = { product_family_code: 'canvas' };
  if (contextId !== undefined) lti[LTI + 'context'] = { id: contextId };
  lti[DL + 'deep_linking_settings'] = {
    deep_link_return_url: RETURN, accept_types: ['ltiResourceLink'], accept_multiple: true
  };
  const res = await launch13(platform, {
    identity: { sub: 'picker-' + uid(), email: defaults.user.email, name: 'Test User' }, lti
  });
  expect(res.statusCode, String(res.text).slice(0, 300)).toBe(302);
}

async function select(payload) {
  await flow._inject('POST', 'http://' + AUTHORITY + '/lti/deep-link/select', payload);
  return flow.lastResponse;
}

const pick = (courseId) => select({ targetType: 'course', courseId, title: 'C' });

function expectContentItem(res) {
  expect(res.statusCode, String(res.text).slice(0, 300)).toBe(200);
  expect(res.text).toContain('action="' + RETURN + '"');
  expect(res.text).toContain('name="JWT"');
}

function expectRefusal(res) {
  expect(res.text).toContain(REFUSAL);
  expect(res.text).not.toContain('name="JWT"');
  expect(res.text).not.toContain(RETURN);
}

describe('the picker selection, LTI 1.3', () => {
  it('select: course the user owns -> content item returned, one connection saved for (platform, context, course)', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const context = 'lms-pick-' + uid();
    await openPicker13(platform, context);

    expectContentItem(await pick(course.id));

    expect(await connectionsFor(course.id)).toBe(1);
    const saved = await LtiCourseConnection.findConnection(platform.id, context, course.id);
    expect(saved).toBeTruthy();
    const owner = await User.findByLogin(defaults.user.email);
    expect(saved.createdBy).toBe(String(owner.id));
  });

  it('select: same selection twice -> still one connection', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const context = 'lms-pick-' + uid();

    await openPicker13(platform, context);
    expectContentItem(await pick(course.id));
    await openPicker13(platform, context);
    expectContentItem(await pick(course.id));

    expect(await connectionsFor(course.id)).toBe(1);
  });

  it('select: course owned by someone else -> fail message, no content item, no connection', async () => {
    const theirs = await ownedCourse('user2');
    const mine = await ownedCourse('user');
    const platform = await seedPlatform();
    await openPicker13(platform, 'lms-pick-' + uid());

    expectRefusal(await pick(theirs.id));
    expect(await connectionsFor(theirs.id)).toBe(0);

    // The request is still open: a course the user owns can be chosen instead.
    expectContentItem(await pick(mine.id));
  });

  it('select: unknown courseId -> fail message', async () => {
    const platform = await seedPlatform();
    const unknown = crypto.randomBytes(12).toString('hex');
    for (const courseId of [unknown, 'no-such-course', undefined]) {
      await openPicker13(platform, 'lms-pick-' + uid());
      expectRefusal(await select(courseId === undefined
        ? { targetType: 'course', title: 'C' }
        : { targetType: 'course', courseId, title: 'C' }));
    }
    expect(await connectionsFor(unknown)).toBe(0);
  });

  it('select: session without contextId -> content item returned, no connection', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    await openPicker13(platform, undefined);

    expectContentItem(await pick(course.id));
    expect(await connectionsFor(course.id)).toBe(0);
  });

  it('end to end 1.3: owner selects in the picker, then a student is the first to launch the new placement in that LMS course: lands on the course', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const context = 'lms-e2e-' + uid();
    await openPicker13(platform, context);
    expectContentItem(await pick(course.id));

    const lti = {};
    const resourceLinkId = 'rl-e2e-' + uid();
    lti[LTI + 'message_type'] = 'LtiResourceLinkRequest';
    lti[LTI + 'roles'] = ['http://purl.imsglobal.org/vocab/lis/v2/membership#Learner'];
    lti[LTI + 'context'] = { id: context };
    lti[LTI + 'custom'] = { trinket_course: course.id };
    lti[LTI + 'resource_link'] = { id: resourceLinkId };
    lti[LTI + 'target_link_uri'] = config.url + '/lti/launch';
    const res = await launch13(platform, {
      identity: { sub: 'student-' + uid(), email: 'student-' + uid() + '@example.com', name: 'A Student' }, lti
    });

    expect(res.statusCode, String(res.text).slice(0, 300)).toBe(302);
    expect(res.headers.location).toContain('/' + course.ownerSlug + '/courses/' + course.slug);
    const row = await LtiResourceLink.findByLink(platform.id, resourceLinkId);
    expect(row && row.courseId).toBe(course.id);
  });
});

describe('the picker selection, LTI 1.1', () => {
  it("1.1 select: connection saved under 'lti11:' + key", async () => {
    const course = await ownedCourse();
    const owner = await User.findByLogin(defaults.user.email);
    const consumer = new LtiConsumer({ key: 'sel-' + uid(), secret: 'shhh-' + uid(),
                                       name: 'select authority', ownerUserId: owner.id });
    await consumer.save();
    const context = 'lms-11-' + uid();
    const body = {
      lti_message_type: 'ContentItemSelectionRequest', lti_version: 'LTI-1p0',
      user_id: 'instructor-' + uid(), roles: 'Instructor', context_id: context,
      lis_person_contact_email_primary: defaults.user.email, lis_person_name_full: 'Test User',
      content_item_return_url: RETURN, accept_multiple: 'false',
      oauth_consumer_key: consumer.key, oauth_nonce: 'n-' + uid(),
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_signature_method: 'HMAC-SHA1', oauth_version: '1.0'
    };
    const url = v.launchUrlFromRequest(
      { headers: { host: AUTHORITY }, info: { hostname: AUTHORITY }, path: '/lti11/launch' },
      config.app.url, publicHostname.resolve);
    body.oauth_signature = v.sign('POST', url, body, consumer.secret);
    await flow._inject('POST', 'http://' + AUTHORITY + '/lti11/launch', body);
    expect(flow.lastResponse.statusCode).toBe(302);

    const res = await pick(course.id);

    expect(res.statusCode, String(res.text).slice(0, 300)).toBe(200);
    expect(res.text).toContain('action="' + RETURN + '"');
    expect(res.text).toContain('content_items');
    expect(await LtiCourseConnection.findConnection('lti11:' + consumer.key, context, course.id)).toBeTruthy();
    expect(await connectionsFor(course.id)).toBe(1);
  });
});
