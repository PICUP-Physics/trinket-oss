// The picker returns a page or an assignment only when the chosen course
// contains it: the form names the lesson, the course must list that lesson and
// the lesson must list the material. Real routes and real courses.
//
// For 1.3 only the JWT signature check is stubbed (ltiVerify.verifyLaunchToken).
const flow     = require('../../helpers/flow.cjs');
const config   = require('config');
const crypto   = require('crypto');
const defaults = require('../../helpers/defaults');
const LtiConsumer         = require('../../../lib/models/ltiConsumer');
const LtiPlatform         = require('../../../lib/models/ltiPlatform');
const LtiCourseConnection = require('../../../lib/models/ltiCourseConnection');
const User      = require('../../../lib/models/user');
const Course    = require('../../../lib/models/course');
const Lesson    = require('../../../lib/models/lesson');
const Material  = require('../../../lib/models/material');
const ltiState  = require('../../../lib/util/ltiState');
const ltiVerify = require('../../../lib/util/ltiVerify');
const v         = require('../../../lib/util/lti11Verify');
const publicHostname = require('../../../lib/util/publicHostname');

const AUTHORITY = 'localhost';
const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const DL  = 'https://purl.imsglobal.org/spec/lti-dl/claim/';
const ISS = 'https://select-material.test';
const DEP = 'deployment-1';
const RETURN = ISS + '/courses/1/deep_linking_response';
const INVALID = 'That selection is not valid. Go back and choose again.';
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

async function ownedCourse() {
  await flow.switchUser('user');
  await flow.createCourse({ name: 'Material ' + uid() });
  const course = flow.lastResponse.body.course;
  flow.cookies = {};
  flow.activeUser = 'user';
  return course;
}

const hexId = () => crypto.randomBytes(12).toString('hex');

// Put a new material on a new lesson of the course, and return both ids.
async function addMaterial(courseId, type) {
  const owner = hexId();
  const material = new Material({ name: 'Material ' + uid(), content: 'text', type: type || 'page', _owner: owner });
  await material.save();
  const lesson = new Lesson({ name: 'Lesson ' + uid(), _owner: owner, materials: [material.id] });
  await lesson.save();
  const doc = await Course.findById(courseId);
  doc.lessons.push(lesson.id);
  await doc.save();
  return { lessonId: String(lesson.id), materialId: String(material.id) };
}

const connectionsFor = (courseId) => LtiCourseConnection.model.countDocuments({ courseId: String(courseId) });

// The course owner opens the 1.3 picker. Leaves the launch session in the jar.
async function openPicker13(productFamily, acceptMultiple) {
  const platform = new LtiPlatform({
    issuer: ISS, clientId: 'client-' + uid(),
    authLoginUrl: ISS + '/api/lti/authorize_redirect',
    jwksUrl: ISS + '/api/lti/security/jwks',
    deploymentIds: [DEP], status: 'active', linkAccountsByEmail: true,
    name: 'Test LMS material', productFamily: productFamily || 'canvas'
  });
  await platform.save();
  flow.cookies = {};
  flow.activeUser = 'user';
  const nonce = 'n-' + uid();
  const target = config.url + '/lti/launch';
  const state = ltiState.sign({ nonce, iss: ISS, clientId: platform.clientId, target });
  const claims = { iss: ISS, nonce, sub: 'picker-' + uid(), email: defaults.user.email, name: 'Test User' };
  claims[LTI + 'deployment_id'] = DEP;
  claims[LTI + 'version']       = '1.3.0';
  claims[LTI + 'message_type']  = 'LtiDeepLinkingRequest';
  claims[LTI + 'roles']         = ['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor'];
  claims[LTI + 'tool_platform'] = { product_family_code: productFamily || 'canvas' };
  claims[LTI + 'context']       = { id: 'lms-' + uid() };
  claims[DL + 'deep_linking_settings'] = {
    deep_link_return_url: RETURN, accept_types: ['ltiResourceLink'], accept_multiple: acceptMultiple !== false
  };
  vi.spyOn(ltiVerify, 'verifyLaunchToken').mockImplementation(() => Promise.resolve(claims));
  await flow._inject('POST', 'http://localhost/lti/launch', { state, id_token: 'stub.jwt.token' });
  expect(flow.lastResponse.statusCode, String(flow.lastResponse.text).slice(0, 300)).toBe(302);
}

// The course owner opens the 1.1 picker.
async function openPicker11() {
  const owner = await User.findByLogin(defaults.user.email);
  const consumer = new LtiConsumer({ key: 'mat-' + uid(), secret: 'shhh-' + uid(),
                                     name: 'select material', ownerUserId: owner.id });
  await consumer.save();
  const body = {
    lti_message_type: 'ContentItemSelectionRequest', lti_version: 'LTI-1p0',
    user_id: 'instructor-' + uid(), roles: 'Instructor', context_id: 'lms-' + uid(),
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
}

async function select(payload) {
  await flow._inject('POST', 'http://' + AUTHORITY + '/lti/deep-link/select', payload);
  return flow.lastResponse;
}

const selection = (targetType, courseId, held) =>
  ({ targetType, courseId, lessonId: held.lessonId, targetId: held.materialId, title: 'T' });

// The content items in the signed return: a JWT for 1.3, a form field for 1.1.
function returned(res) {
  expect(res.statusCode, String(res.text).slice(0, 300)).toBe(200);
  expect(res.text).toContain('action="' + RETURN + '"');
  const jwt = /name="JWT" value="([^"]+)"/.exec(res.text);
  if (jwt) return Buffer.from(jwt[1].split('.')[1], 'base64').toString();
  expect(res.text).toContain('content_items');
  return res.text;
}

function expectInvalid(res) {
  expect(res.text).toContain(INVALID);
  expect(res.text).not.toContain('name="JWT"');
  expect(res.text).not.toContain('content_items');
  expect(res.text).not.toContain(RETURN);
}

describe('the picker selection of a page or assignment', () => {
  it.each(['page', 'assignment'])('a %s of the course is returned', async (type) => {
    const course = await ownedCourse();
    const held = await addMaterial(course.id, type);
    await openPicker13();

    const res = await select(selection(type, course.id, held));

    expect(returned(res)).toContain(held.materialId);
    expect(await connectionsFor(course.id)).toBe(1);
  });

  it.each([
    ['1.3', () => openPicker13()],
    ['1.1', () => openPicker11()]
  ])('%s: a material from another course is refused', async (version, open) => {
    const course = await ownedCourse();
    const elsewhere = await ownedCourse();
    const mine = await addMaterial(course.id);
    const theirs = await addMaterial(elsewhere.id);
    await open();
    const find = vi.spyOn(Material, 'findById');

    // A page without a title is the one selection whose material the route reads.
    expectInvalid(await select({ targetType: 'page', courseId: course.id,
      lessonId: mine.lessonId, targetId: theirs.materialId }));

    expect(find.mock.calls.map((c) => String(c[0]))).not.toContain(theirs.materialId);
    expect(await connectionsFor(course.id)).toBe(0);
  });

  it('a lesson from another course is refused', async () => {
    const course = await ownedCourse();
    const elsewhere = await ownedCourse();
    await addMaterial(course.id);
    const theirs = await addMaterial(elsewhere.id);
    await openPicker13();
    const find = vi.spyOn(Lesson, 'findById');

    expectInvalid(await select(selection('assignment', course.id, theirs)));

    expect(find).not.toHaveBeenCalled();
    expect(await connectionsFor(course.id)).toBe(0);
  });

  it.each(['page', 'assignment'])('a material in a different lesson of the same course is refused (%s)', async (type) => {
    const course = await ownedCourse();
    const first = await addMaterial(course.id, type);
    const second = await addMaterial(course.id, type);
    await openPicker13();

    expectInvalid(await select(selection(type, course.id,
      { lessonId: first.lessonId, materialId: second.materialId })));
    expect(await connectionsFor(course.id)).toBe(0);
  });

  it.each(['page', 'assignment'])('a missing or non-string lessonId is refused (%s)', async (type) => {
    const course = await ownedCourse();
    const held = await addMaterial(course.id, type);
    await openPicker13();

    expectInvalid(await select({ targetType: type, courseId: course.id, targetId: held.materialId, title: 'T' }));
    expectInvalid(await select(Object.assign(selection(type, course.id, held), { lessonId: [held.lessonId] })));
    expect(await connectionsFor(course.id)).toBe(0);
  });

  it('a lesson that cannot be read is refused, and choosing again works', async () => {
    const course = await ownedCourse();
    const held = await addMaterial(course.id);
    await openPicker13();
    const stub = vi.spyOn(Lesson, 'findById').mockImplementation(() => Promise.reject(new Error('unavailable')));

    expectInvalid(await select(selection('page', course.id, held)));
    expect(await connectionsFor(course.id)).toBe(0);

    stub.mockRestore();
    expect(returned(await select(selection('page', course.id, held)))).toContain(held.materialId);
  });

  it('a listed lesson whose document is gone is refused', async () => {
    const course = await ownedCourse();
    const held = await addMaterial(course.id);
    await openPicker13();
    const stub = vi.spyOn(Lesson, 'findById').mockImplementation(() => Promise.resolve(null));

    expectInvalid(await select(selection('page', course.id, held)));

    expect(stub.mock.calls.map((c) => String(c[0]))).toContain(held.lessonId);
    expect(await connectionsFor(course.id)).toBe(0);
  });

  it('a refused selection can be corrected', async () => {
    const course = await ownedCourse();
    const held = await addMaterial(course.id, 'assignment');
    await openPicker13();

    expectInvalid(await select(selection('assignment', course.id,
      { lessonId: held.lessonId, materialId: hexId() })));

    expect(returned(await select(selection('assignment', course.id, held)))).toContain(held.materialId);
    expect(await connectionsFor(course.id)).toBe(1);
  });

  it.each([
    ['page', 'canvas'],          // content mode
    ['page', 'moodle'],          // tabs for both
    ['assignment', 'moodle'],
    ['assignment', 'canvas', false] // assignments only
  ])("the picker page's forms carry the lesson id (%s, %s)", async (type, productFamily, acceptMultiple) => {
    const course = await ownedCourse();
    const held = await addMaterial(course.id, type);
    await openPicker13(productFamily, acceptMultiple);

    await flow._inject('GET', 'http://localhost/lti/deep-link');

    const forms = (flow.lastResponse.text.match(/<form[\s\S]*?<\/form>/g) || []).filter((f) =>
      f.includes('value="' + type + '"') && f.includes('value="' + held.materialId + '"'));
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('name="lessonId" value="' + held.lessonId + '"');
  });
});
