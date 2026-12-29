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
const Course    = require('../../../lib/models/course');
const ltiState  = require('../../../lib/util/ltiState');
const ltiVerify = require('../../../lib/util/ltiVerify');
const v         = require('../../../lib/util/lti11Verify');
const publicHostname = require('../../../lib/util/publicHostname');

// These tests make a save fail by replacing save on the model's prototype. A
// Firestore document carries its own save, which that does not reach, so they
// run on Mongo only. A failed lookup takes the same path and runs on both.
const FIRESTORE = process.env.TEST_DB_BACKEND === 'firestore';

const AUTHORITY = 'localhost';
const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const DL  = 'https://purl.imsglobal.org/spec/lti-dl/claim/';
const ISS = 'https://select-authority.test';
const DEP = 'deployment-1';
const RETURN = ISS + '/courses/1/deep_linking_response';
const REFUSAL = 'You can only add a course you own or manage.';
const INVALID = 'That selection is not valid. Go back and choose again.';
const NOT_SAVED = 'Could not save the connection to your LMS course. Please try again.';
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

const connectionsFor = (courseId) =>
  Promise.resolve(LtiCourseConnection.model.find({ courseId: String(courseId) })).then((rows) => rows.length);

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

// The signed response the picker returns to the LMS carries the content items.
function contentItems(res) {
  const token = /name="JWT" value="([^"]+)"/.exec(res.text)[1];
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString())[DL + 'content_items'];
}

async function addLesson(course) {
  await flow.switchUser('user');
  await flow._inject('POST', '/api/courses/' + course.id + '/lessons', { name: 'Topic ' + uid() });
  const body = flow.lastResponse.body;
  const lesson = body.data || body.lesson;
  flow.cookies = {};
  return String(lesson.id);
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
  return res;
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

function expectRefusal(res, message) {
  expect(res.text).toContain(message || REFUSAL);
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

  it('select: courseId that is not a string -> fail message, no content item, no connection', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    await openPicker13(platform, 'lms-pick-' + uid());
    const find = vi.spyOn(Course, 'findById');

    expectRefusal(await pick([course.id]));

    expect(find).not.toHaveBeenCalled();
    expect(await connectionsFor(course.id)).toBe(0);
  });

  it('select: the returned item names the checked course by its own id', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    await openPicker13(platform, 'lms-pick-' + uid());
    // Whatever form the request used to find it, the item carries course.id.
    const findById = Course.findById;
    vi.spyOn(Course, 'findById').mockImplementation((id, cb) =>
      findById.call(Course, id === 'alias' ? course.id : id, cb));

    const res = await pick('alias');

    expectContentItem(res);
    expect(contentItems(res)[0].custom.trinket_course).toBe(String(course.id));
  });

  it.each(['topic', 'page', 'assignment'])('select: %s without a targetId -> fail message, nothing returned', async (targetType) => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    await openPicker13(platform, 'lms-pick-' + uid());

    expectRefusal(await select({ targetType, courseId: course.id, title: 'x' }), INVALID);
    expectRefusal(await select({ targetType, courseId: course.id, targetId: ['a'], title: 'x' }), INVALID);
    expect(await connectionsFor(course.id)).toBe(0);

    // The request is still open.
    expectContentItem(await pick(course.id));
  });

  it('select: a topic of the chosen course is returned', async () => {
    const course = await ownedCourse();
    const lessonId = await addLesson(course);
    const platform = await seedPlatform();
    await openPicker13(platform, 'lms-pick-' + uid());

    const res = await select({ targetType: 'topic', courseId: course.id, targetId: lessonId, title: 'T' });

    expectContentItem(res);
    expect(contentItems(res)[0].custom.trinket_topic).toBe(lessonId);
  });

  it('select: a topic from another course -> fail message, nothing returned, no connection', async () => {
    const course = await ownedCourse();
    const elsewhere = await ownedCourse();
    const lessonId = await addLesson(elsewhere);
    const platform = await seedPlatform();
    await openPicker13(platform, 'lms-pick-' + uid());

    expectRefusal(await select({ targetType: 'topic', courseId: course.id, targetId: lessonId, title: 'T' }), INVALID);
    expect(await connectionsFor(course.id)).toBe(0);
  });

  async function failsThenWorks(spy) {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    await openPicker13(platform, 'lms-pick-' + uid());
    const stub = spy().mockImplementation(() => Promise.reject(new Error('unavailable')));

    expectRefusal(await pick(course.id), NOT_SAVED);
    expect(await connectionsFor(course.id)).toBe(0);

    stub.mockRestore();
    expectContentItem(await pick(course.id));
    expect(await connectionsFor(course.id)).toBe(1);
  }

  it.skipIf(FIRESTORE)('select: the save of the connection fails -> says so, nothing returned, and choosing again works',
    () => failsThenWorks(() => vi.spyOn(LtiCourseConnection.model.prototype, 'save')));

  it('select: the lookup of the connection fails -> says so, nothing returned, and choosing again works',
    () => failsThenWorks(() => vi.spyOn(LtiCourseConnection, 'findConnection')));

  it('select: context carried only in the ctx token -> connection saved with its context id', async () => {
    const course = await ownedCourse();
    const platform = await seedPlatform();
    const context = 'lms-ctx-' + uid();
    const opened = await openPicker13(platform, context);
    const ctx = decodeURIComponent(/[?&]ctx=([^&]+)/.exec(opened.headers.location)[1]);
    // The instructor's own sign-in, which holds no copy of the launch context.
    flow.cookies = {};
    await flow.switchUser('user');

    expectContentItem(await select({ ctx, targetType: 'course', courseId: course.id, title: 'C' }));

    expect(await LtiCourseConnection.findConnection(platform.id, context, course.id)).toBeTruthy();
    expect(await connectionsFor(course.id)).toBe(1);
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

// The course owner opens the 1.1 picker from the LMS course `context`.
async function openPicker11(context) {
  const owner = await User.findByLogin(defaults.user.email);
  const consumer = new LtiConsumer({ key: 'sel-' + uid(), secret: 'shhh-' + uid(),
                                     name: 'select authority', ownerUserId: owner.id });
  await consumer.save();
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
  return consumer;
}

describe('the picker selection, LTI 1.1', () => {
  it.skipIf(FIRESTORE)("1.1 select: connection that cannot be saved -> says so, no return form; choosing again works", async () => {
    const course = await ownedCourse();
    const context = 'lms-11-' + uid();
    const consumer = await openPicker11(context);
    const stub = vi.spyOn(LtiCourseConnection.model.prototype, 'save')
      .mockImplementation(() => Promise.reject(new Error('unavailable')));

    const failed = await pick(course.id);
    expect(failed.text).toContain(NOT_SAVED);
    expect(failed.text).not.toContain('content_items');
    expect(failed.text).not.toContain(RETURN);

    stub.mockRestore();
    const res = await pick(course.id);
    expect(res.text).toContain('content_items');
    expect(await connectionsFor(course.id)).toBe(1);
    expect(await LtiCourseConnection.findConnection('lti11:' + consumer.key, context, course.id)).toBeTruthy();
  });

  it("1.1 select: connection saved under 'lti11:' + key", async () => {
    const course = await ownedCourse();
    const context = 'lms-11-' + uid();
    const consumer = await openPicker11(context);

    const res = await pick(course.id);

    expect(res.statusCode, String(res.text).slice(0, 300)).toBe(200);
    expect(res.text).toContain('action="' + RETURN + '"');
    expect(res.text).toContain('content_items');
    expect(await LtiCourseConnection.findConnection('lti11:' + consumer.key, context, course.id)).toBeTruthy();
    expect(await connectionsFor(course.id)).toBe(1);
  });
});
