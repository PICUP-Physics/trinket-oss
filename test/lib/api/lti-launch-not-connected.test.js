// A launch that would start a new placement on a course the LMS course is not
// connected to, by someone who does not manage that course, gets a setup page.
// Both LTI versions, end to end through the real routes with real courses.
//
// For 1.3 only the JWT signature check is stubbed (ltiVerify.verifyLaunchToken);
// state, nonce, provisioning and the placement rule all run for real.
const flow      = require('../../helpers/flow.cjs');
const config    = require('config');
const crypto    = require('crypto');
const defaults  = require('../../helpers/defaults');
const LtiConsumer     = require('../../../lib/models/ltiConsumer');
const LtiPlatform     = require('../../../lib/models/ltiPlatform');
const LtiResourceLink = require('../../../lib/models/ltiResourceLink');
const User      = require('../../../lib/models/user');
const Trinket   = require('../../../lib/models/trinket');
const ltiState  = require('../../../lib/util/ltiState');
const ltiVerify = require('../../../lib/util/ltiVerify');
const v         = require('../../../lib/util/lti11Verify');
const publicHostname = require('../../../lib/util/publicHostname');

const AUTHORITY = 'localhost';
const uid = () => Math.random().toString(36).slice(2, 10);

const HEADING = 'This link is not set up yet';
const TEACHER_TEXT = 'This trinket course is not connected to this LMS course.';
const OTHER_TEXT = 'Your instructor needs to finish setting up this link.';

// ltiState signs the 1.3 `state` token with the Tool key.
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
  await flow.createCourse({ name: 'Unconnected ' + uid() });
  const course = flow.lastResponse.body.course;
  flow.cookies = {};
  flow.activeUser = 'user';
  return course;
}

const coursePath = (course) => '/' + course.ownerSlug + '/courses/' + course.slug;

async function enrolledRole(email, course) {
  const user = await User.findByLogin(email);
  expect(user, 'the launch provisioned a user').toBeTruthy();
  const ctx = user.getByContext('course:' + course.id);
  return ctx && ctx.roles && ctx.roles[0];
}

function expectSetupPage() {
  expect(flow.lastResponse.statusCode,
    'location: ' + flow.lastResponse.headers.location +
    ', session cookie: ' + !!flow.lastResponse.headers['set-cookie']).toBe(403);
  expect(flow.lastResponse.headers.location).toBeUndefined();
  expect(flow.lastResponse.text).toContain(HEADING);
  // It is the page's only heading.
  expect(flow.lastResponse.text).toMatch(new RegExp('<h1[^>]*>' + HEADING + '</h1>'));
}

async function expectRefused(platformId, resourceLinkId, email, course) {
  expectSetupPage();
  expect(flow.lastResponse.headers['set-cookie'], 'no session cookie').toBeUndefined();
  expect(await LtiResourceLink.findByLink(platformId, resourceLinkId)).toBeFalsy();
  expect(await enrolledRole(email, course)).toBeFalsy();
}

// --- LTI 1.1 ---------------------------------------------------------------

async function seedConsumer(extra) {
  const consumer = new LtiConsumer(Object.assign(
    { key: 'nc-' + uid(), secret: 'shhh-' + uid(), name: 'not connected' }, extra || {}));
  await consumer.save();
  return consumer;
}

async function launch11(consumer, extra) {
  flow.cookies = {};
  const body = Object.assign({
    lti_message_type: 'basic-lti-launch-request',
    lti_version: 'LTI-1p0',
    resource_link_id: 'rl-nc-' + uid(),
    context_id: 'lms-' + uid(),
    user_id: 'u-' + uid(),
    roles: 'Learner',
    lis_person_contact_email_primary: 'nc-' + uid() + '@example.com',
    lis_person_name_full: 'Not Connected',
    oauth_consumer_key: consumer.key,
    oauth_nonce: 'n-' + uid(),
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_version: '1.0'
  }, extra || {});
  const url = v.launchUrlFromRequest(
    { headers: { host: AUTHORITY }, info: { hostname: AUTHORITY }, path: '/lti11/launch' },
    config.app.url, publicHostname.resolve);
  body.oauth_signature = v.sign('POST', url, body, consumer.secret);
  await flow._inject('POST', 'http://' + AUTHORITY + '/lti11/launch', body);
  return body;
}

describe('LTI 1.1 launch of an unconnected placement', () => {
  it('1.1: student, ?course= of an unconnected course: 403 page, not enrolled, no LtiResourceLink saved, no session cookie', async () => {
    const course = await ownedCourse();
    const consumer = await seedConsumer();

    const body = await launch11(consumer, { custom_trinket_course: course.id });

    await expectRefused('lti11:' + consumer.key, body.resource_link_id,
      body.lis_person_contact_email_primary, course);
  });

  it('1.1: the same launch twice: still nothing saved', async () => {
    const course = await ownedCourse();
    const consumer = await seedConsumer();
    const same = {
      custom_trinket_course: course.id,
      resource_link_id: 'rl-twice-' + uid(),
      context_id: 'lms-twice',
      user_id: 'twice-' + uid(),
      lis_person_contact_email_primary: 'twice-' + uid() + '@example.com'
    };

    await launch11(consumer, same);
    expectSetupPage();
    await launch11(consumer, same);

    await expectRefused('lti11:' + consumer.key, same.resource_link_id,
      same.lis_person_contact_email_primary, course);
  });

  it('1.1: course owner launches the placement, then a student launches a second new placement with the same context_id: student lands on the course', async () => {
    const course = await ownedCourse();
    const owner = await User.findByLogin(defaults.user.email);
    // The key's owner is linked to their own account by email.
    const consumer = await seedConsumer({ ownerUserId: owner.id });
    const context = 'lms-shared-' + uid();

    await launch11(consumer, {
      custom_trinket_course: course.id, context_id: context, roles: 'Instructor',
      lis_person_contact_email_primary: defaults.user.email
    });
    expect(flow.lastResponse.statusCode).toBe(302);
    expect(flow.lastResponse.headers.location).toContain(coursePath(course));

    const body = await launch11(consumer, { custom_trinket_course: course.id, context_id: context });

    expect(flow.lastResponse.statusCode).toBe(302);
    expect(flow.lastResponse.headers.location).toContain(coursePath(course));
    expect(await enrolledRole(body.lis_person_contact_email_primary, course)).toBe('course-student');
    const row = await LtiResourceLink.findByLink('lti11:' + consumer.key, body.resource_link_id);
    expect(row && row.courseId).toBe(course.id);
  });

  it('1.1: teacher role sees the teacher wording; learner sees the other wording; neither names the course', async () => {
    const course = await ownedCourse();
    const consumer = await seedConsumer();
    const neverNamed = () => {
      expect(flow.lastResponse.text).not.toContain(course.name);
      expect(flow.lastResponse.text).not.toContain(course.slug);
      expect(flow.lastResponse.text).not.toContain(course.id);
    };

    // An LMS teacher role does not make the launcher a manager of the course.
    await launch11(consumer, { custom_trinket_course: course.id, roles: 'Instructor' });
    expectSetupPage();
    expect(flow.lastResponse.text).toContain(TEACHER_TEXT);
    expect(flow.lastResponse.text).not.toContain(OTHER_TEXT);
    neverNamed();

    await launch11(consumer, { custom_trinket_course: course.id, roles: 'Learner' });
    expectSetupPage();
    expect(flow.lastResponse.text).toContain(OTHER_TEXT);
    expect(flow.lastResponse.text).not.toContain(TEACHER_TEXT);
    neverNamed();
  });
});

// --- LTI 1.3 ---------------------------------------------------------------

const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const ISS = 'https://canvas.test';
const DEP = 'deployment-1';

async function seedPlatform() {
  const platform = new LtiPlatform({
    issuer: ISS, clientId: 'client-' + uid(),
    authLoginUrl: ISS + '/api/lti/authorize_redirect',
    jwksUrl: ISS + '/api/lti/security/jwks',
    deploymentIds: [DEP], status: 'active', linkAccountsByEmail: true,
    name: 'Test Canvas', productFamily: 'canvas'
  });
  await platform.save();
  return platform;
}

async function launch13(platform, options) {
  flow.cookies = {};
  const nonce = 'n-' + uid();
  const target = config.url + (options.path || '/lti/launch');
  const state = ltiState.sign({ nonce, iss: ISS, clientId: platform.clientId, target });
  const claims = {
    iss: ISS, sub: 'sub-' + uid(), nonce,
    email: options.email, name: 'Thirteen Launcher'
  };
  claims[LTI + 'deployment_id']   = DEP;
  claims[LTI + 'message_type']    = 'LtiResourceLinkRequest';
  claims[LTI + 'version']         = '1.3.0';
  claims[LTI + 'roles']           = ['http://purl.imsglobal.org/vocab/lis/v2/membership#' + (options.role || 'Learner')];
  claims[LTI + 'context']         = { id: 'lms-13-' + uid() };
  claims[LTI + 'custom']          = { trinket_course: options.courseId };
  claims[LTI + 'resource_link']   = { id: options.resourceLinkId };
  claims[LTI + 'target_link_uri'] = target;
  vi.spyOn(ltiVerify, 'verifyLaunchToken').mockImplementation(() => Promise.resolve(claims));
  await flow._inject('POST', 'http://localhost/lti/launch', { state, id_token: 'stub.jwt.token' });
}

describe('LTI 1.3 launch of an unconnected placement', () => {
  it('1.3: student, trinket_course of an unconnected course: 403 page, not enrolled, nothing saved', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const email = 'nc13-' + uid() + '@example.com';
    const resourceLinkId = 'rl-13-' + uid();

    await launch13(platform, { email, courseId: course.id, resourceLinkId });

    await expectRefused(platform.id, resourceLinkId, email, course);
    expect(flow.lastResponse.text).toContain(OTHER_TEXT);
  });

  it('1.3: teacher role sees the teacher wording', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const email = 'nc13-t-' + uid() + '@example.com';
    const resourceLinkId = 'rl-13-t-' + uid();

    await launch13(platform, { email, role: 'Instructor', courseId: course.id, resourceLinkId });

    expectSetupPage();
    expect(flow.lastResponse.text).toContain(TEACHER_TEXT);
    expect(flow.lastResponse.text).not.toContain(OTHER_TEXT);
  });

  it('1.3: course owner starts a new placement and lands on the course', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const resourceLinkId = 'rl-13-own-' + uid();

    await launch13(platform, {
      email: defaults.user.email, role: 'Instructor', courseId: course.id, resourceLinkId });

    expect(flow.lastResponse.statusCode,
      String(flow.lastResponse.text).slice(0, 300)).toBe(302);
    expect(flow.lastResponse.headers.location).toContain(coursePath(course));
    const row = await LtiResourceLink.findByLink(platform.id, resourceLinkId);
    expect(row && row.courseId).toBe(course.id);
  });

  it('1.3: existing placement still lands on the course', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const email = 'old13-' + uid() + '@example.com';
    const resourceLinkId = 'rl-13-old-' + uid();
    await new LtiResourceLink({ platformId: platform.id, resourceLinkId,
      courseId: course.id, targetType: 'course', targetId: course.id }).save();

    await launch13(platform, { email, courseId: course.id, resourceLinkId });

    expect(flow.lastResponse.statusCode,
      String(flow.lastResponse.text).slice(0, 300)).toBe(302);
    expect(flow.lastResponse.headers.location).toContain(coursePath(course));
    expect(await enrolledRole(email, course)).toBe('course-student');
  });

  it('1.3: a review launch is decided by the submission, not by the placement rule', async () => {
    const reviewed = await ownedCourse('user');
    const other = await ownedCourse('user2');
    const platform = await seedPlatform();
    vi.spyOn(Trinket, 'findById').mockImplementation(() => Promise.resolve(
      { id: 'sub-nc', lang: 'python3', courseId: reviewed.id }));
    const resourceLinkId = 'rl-13-review-' + uid();

    // The grader manages the submission's course, not the one the launch names.
    await launch13(platform, {
      email: defaults.user.email, role: 'Instructor', courseId: other.id,
      resourceLinkId, path: '/lti/review/sub-nc' });

    expect(flow.lastResponse.statusCode,
      String(flow.lastResponse.text).slice(0, 300)).toBe(302);
    expect(flow.lastResponse.headers.location).toBe('/lti/review-panel/sub-nc');
    expect(await LtiResourceLink.findByLink(platform.id, resourceLinkId)).toBeFalsy();
  });

  it('1.3: a refused review launch by someone who may not review gets 403, no session, no enrolment', async () => {
    const reviewed = await ownedCourse('user');
    const other = await ownedCourse('user2');
    const platform = await seedPlatform();
    vi.spyOn(Trinket, 'findById').mockImplementation(() => Promise.resolve(
      { id: 'sub-nc2', lang: 'python3', courseId: reviewed.id }));
    const email = 'nc13-r-' + uid() + '@example.com';
    const resourceLinkId = 'rl-13-norev-' + uid();

    await launch13(platform, { email, courseId: other.id, resourceLinkId, path: '/lti/review/sub-nc2' });

    expect(flow.lastResponse.statusCode,
      String(flow.lastResponse.text).slice(0, 300)).toBe(403);
    expect(flow.lastResponse.headers.location).toBeUndefined();
    expect(flow.lastResponse.headers['set-cookie'], 'no session cookie').toBeUndefined();
    expect(await LtiResourceLink.findByLink(platform.id, resourceLinkId)).toBeFalsy();
    expect(await enrolledRole(email, reviewed)).toBeFalsy();
    expect(await enrolledRole(email, other)).toBeFalsy();
  });
});
