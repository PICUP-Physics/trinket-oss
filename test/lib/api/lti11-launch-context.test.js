// The LTI 1.1 context_id form field is carried into the launch claims, so the
// saved placement records which LMS course it came from.
const flow     = require('../../helpers/flow.cjs');
const config   = require('config');
const LtiConsumer     = require('../../../lib/models/ltiConsumer');
const LtiResourceLink = require('../../../lib/models/ltiResourceLink');
const Course          = require('../../../lib/models/course');
const v        = require('../../../lib/util/lti11Verify');
const publicHostname = require('../../../lib/util/publicHostname');

const AUTHORITY = 'localhost';
const PATH = '/lti11/launch';
const serverUrl = () => v.launchUrlFromRequest(
  { headers: { host: AUTHORITY }, info: { hostname: AUTHORITY }, path: PATH },
  config.app.url, publicHostname.resolve);
const uid = () => Math.random().toString(36).slice(2, 10);

describe('LTI 1.1 launch context', () => {
  beforeEach(() => { flow.cookies = {}; });
  afterEach(() => vi.restoreAllMocks());

  it('1.1: an existing placement learns its context id and keeps its lastUpdated', async () => {
    const consumer = new LtiConsumer({ key: 'ctx-' + uid(), secret: 'shhh-' + uid(), name: 'context' });
    await consumer.save();
    const course = { id: 'course-' + uid(), ownerSlug: 'someone', slug: 'physics-1', lessons: [],
                     addUser: () => Promise.resolve({}) };
    vi.spyOn(Course, 'findById').mockImplementation(() => Promise.resolve(course));
    const platformId = 'lti11:' + consumer.key;
    const resourceLinkId = 'rl-ctx-' + uid();
    await new LtiResourceLink({ platformId: platformId, resourceLinkId: resourceLinkId,
      courseId: course.id, targetType: 'course', targetId: course.id }).save();
    const before = await LtiResourceLink.findByLink(platformId, resourceLinkId);
    expect(before.contextId).toBeFalsy();
    // So that a fresh stamp could not equal the old one.
    await new Promise((r) => setTimeout(r, 20));

    const body = {
      lti_message_type: 'basic-lti-launch-request',
      lti_version: 'LTI-1p0',
      resource_link_id: resourceLinkId,
      context_id: 'lms-course-43',
      user_id: 'student-' + uid(),
      roles: 'Learner',
      lis_person_contact_email_primary: 'ctx-' + uid() + '@example.com',
      lis_person_name_full: 'Context Student',
      oauth_consumer_key: consumer.key,
      oauth_nonce: 'c-' + uid(),
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_version: '1.0'
    };
    body.oauth_signature = v.sign('POST', serverUrl(), body, consumer.secret);

    await flow._inject('POST', 'http://' + AUTHORITY + PATH, body);

    expect(flow.lastResponse.statusCode).toBe(302);
    const after = await LtiResourceLink.findByLink(platformId, resourceLinkId);
    expect(after.contextId).toBe('lms-course-43');
    expect(after.lastUpdated.getTime()).toBe(before.lastUpdated.getTime());
  });

  it('1.1: context_id reaches resolveTarget as the context claim', async () => {
    const consumer = new LtiConsumer({ key: 'ctx-' + uid(), secret: 'shhh-' + uid(), name: 'context' });
    await consumer.save();
    // Stubbed so that whoever launches is the course owner.
    const course = { id: 'course-' + uid(), slug: 'physics-1', lessons: [],
                     addUser: () => Promise.resolve({}) };
    let launcher;
    const ltiProvision = require('../../../lib/util/ltiProvision');
    const provision = ltiProvision.provisionUser;
    vi.spyOn(ltiProvision, 'provisionUser').mockImplementation((...args) =>
      provision(...args).then((user) => { launcher = user; return user; }));
    vi.spyOn(Course, 'findById').mockImplementation(() => Promise.resolve(
      Object.assign({ ownerSlug: launcher.username }, course)));

    const body = {
      lti_message_type: 'basic-lti-launch-request',
      lti_version: 'LTI-1p0',
      resource_link_id: 'rl-ctx-' + uid(),
      context_id: 'lms-course-42',
      custom_trinket_course: course.id,
      user_id: 'owner-' + uid(),
      roles: 'Instructor',
      lis_person_contact_email_primary: 'ctx-' + uid() + '@example.com',
      lis_person_name_full: 'Context Owner',
      oauth_consumer_key: consumer.key,
      oauth_nonce: 'c-' + uid(),
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_version: '1.0'
    };
    body.oauth_signature = v.sign('POST', serverUrl(), body, consumer.secret);

    await flow._inject('POST', 'http://' + AUTHORITY + PATH, body);

    expect(flow.lastResponse.statusCode).toBe(302);
    const row = await LtiResourceLink.findByLink('lti11:' + consumer.key, body.resource_link_id);
    expect(row, 'the placement is saved').toBeTruthy();
    expect(row.contextId).toBe('lms-course-42');
  });

  it('1.1: a resource_link_id that is not a single string reaches resolveTarget as an empty id', async () => {
    const consumer = new LtiConsumer({ key: 'ctx-' + uid(), secret: 'shhh-' + uid(), name: 'context' });
    await consumer.save();
    const ltiTarget = require('../../../lib/util/ltiTarget');
    const resolve = vi.spyOn(ltiTarget, 'resolveTarget')
      .mockImplementation(() => Promise.resolve({ course: null }));

    const body = {
      lti_message_type: 'basic-lti-launch-request',
      lti_version: 'LTI-1p0',
      resource_link_id: ['rl-a', 'rl-b'],
      user_id: 'student-' + uid(),
      roles: 'Learner',
      lis_person_contact_email_primary: 'ctx-' + uid() + '@example.com',
      lis_person_name_full: 'Context Student',
      oauth_consumer_key: consumer.key,
      oauth_nonce: 'c-' + uid(),
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_version: '1.0'
    };
    body.oauth_signature = v.sign('POST', serverUrl(), body, consumer.secret);

    await flow._inject('POST', 'http://' + AUTHORITY + PATH, body);

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0][0]['https://purl.imsglobal.org/spec/lti/claim/resource_link'])
      .toEqual({ id: '' });
  });
});
