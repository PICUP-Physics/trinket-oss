'use strict';

// ltiTarget.resolveTarget: who may start a new placement. A placement seen for
// the first time attaches to a course only when the launching user manages it,
// or the course is already connected to the same LMS course on that platform.
// A placement that already has a row resolves for anyone.
const Course              = require('../../lib/models/course');
const LtiResourceLink     = require('../../lib/models/ltiResourceLink');
const LtiCourseConnection = require('../../lib/models/ltiCourseConnection');
const ltiCourseConnection = require('../../lib/util/ltiCourseConnection');
const ltiTarget           = require('../../lib/util/ltiTarget');

const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const uid = () => Math.random().toString(36).slice(2, 10);

let platform, course, rlId;

const owner       = { username: 'teacher', hasPermission: () => false };
const courseAdmin = {
  username: 'helper',
  hasPermission: (perm, type, ctx) => perm === 'manage-course-access' && type === 'course' && ctx.id === course.id
};
const student     = { username: 'pupil', hasPermission: () => false };

function claimsFor(contextId, custom, extra) {
  const c = Object.assign({}, extra || {});
  c[LTI + 'resource_link'] = { id: rlId };
  if (contextId !== undefined) c[LTI + 'context'] = { id: contextId };
  c[LTI + 'custom'] = custom || { trinket_course: course.id };
  return c;
}

function savedRow() {
  return LtiResourceLink.findByLink(platform.id, rlId);
}

async function seedRow(fields) {
  const rec = new LtiResourceLink(Object.assign({
    platformId: platform.id, resourceLinkId: 'rl-earlier-' + uid(), courseId: course.id,
    targetType: 'course', targetId: course.id
  }, fields));
  await rec.save();
  return rec;
}

describe('ltiTarget.resolveTarget: starting a placement', () => {
  beforeEach(() => {
    platform = { id: 'lti11:conn-' + uid() };
    course   = { id: 'course-' + uid(), ownerSlug: 'teacher', slug: 'physics-1', lessons: [] };
    rlId     = 'rl-' + uid();
    vi.spyOn(Course, 'findById').mockImplementation((id) => Promise.resolve(id === course.id ? course : null));
  });
  afterEach(() => vi.restoreAllMocks());

  async function expectRefused(claims, user) {
    const t = await ltiTarget.resolveTarget(claims, platform, user);
    expect(t).toEqual({ course: null, refused: 'not-connected' });
    expect(await savedRow(), 'nothing may be saved').toBeFalsy();
  }

  it('new placement, launcher owns the course: resolves and saves the row with the context id', async () => {
    const t = await ltiTarget.resolveTarget(claimsFor(' lms-7 '), platform, owner);

    expect(t.course).toBe(course);
    expect(t.refused).toBeUndefined();
    const rec = await savedRow();
    expect(rec.courseId).toBe(course.id);
    expect(rec.contextId, 'saved exactly as delivered').toBe(' lms-7 ');
  });

  it('new placement, launcher is course-admin: resolves', async () => {
    const t = await ltiTarget.resolveTarget(claimsFor('lms-7'), platform, courseAdmin);

    expect(t.course).toBe(course);
    expect(await savedRow()).toBeTruthy();
  });

  it('new placement, student, LMS course already connected by an earlier row: resolves', async () => {
    await seedRow({ contextId: 'lms-7' });

    const t = await ltiTarget.resolveTarget(claimsFor('lms-7'), platform, student);

    expect(t.course).toBe(course);
    expect((await savedRow()).contextId).toBe('lms-7');
  });

  it('new placement, student, connection record exists: resolves', async () => {
    await new LtiCourseConnection({ platformId: platform.id, contextId: 'lms-7', courseId: course.id }).save();

    const t = await ltiTarget.resolveTarget(claimsFor('lms-7'), platform, student);

    expect(t.course).toBe(course);
    expect(await savedRow()).toBeTruthy();
  });

  it('new placement, student, unconnected: refused, no row saved', async () => {
    await expectRefused(claimsFor('lms-7'), student);
  });

  it('new placement, LMS teacher role in claims but not a course manager, unconnected: refused', async () => {
    const roles = {};
    roles[LTI + 'roles'] = ['http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor'];
    await expectRefused(claimsFor('lms-7', null, roles), student);
  });

  it('new placement, no context id, student: refused even though an old row for the course has no contextId', async () => {
    await seedRow({});
    await expectRefused(claimsFor(undefined), student);
  });

  it('new placement, user undefined: refused', async () => {
    await expectRefused(claimsFor('lms-7'), undefined);
  });

  it('new placement, launcher owns the course, unusable context id: saves the row without one', async () => {
    const t = await ltiTarget.resolveTarget(claimsFor('   '), platform, owner);

    expect(t.course).toBe(course);
    expect((await savedRow()).contextId).toBeUndefined();
  });

  let update;
  function stubExisting(fields) {
    update = vi.spyOn(LtiResourceLink, 'findByIdAndUpdate').mockImplementation(() => Promise.resolve({}));
    const existing = Object.assign({ id: 'row-' + uid(), courseId: course.id, targetType: 'course' }, fields,
                                   { save: vi.fn(() => Promise.resolve()) });
    vi.spyOn(LtiResourceLink, 'findByLink').mockImplementation(() => Promise.resolve(existing));
    return existing;
  }

  it('existing placement, launcher is a student of an unrelated course: still resolves, rule not consulted', async () => {
    stubExisting({ contextId: 'lms-7' });
    const rule       = vi.spyOn(ltiCourseConnection, 'mayStartPlacement');
    const connection = vi.spyOn(LtiCourseConnection, 'findConnection');
    const inContext  = vi.spyOn(LtiResourceLink, 'findInContext');

    const t = await ltiTarget.resolveTarget(claimsFor('lms-other'), platform, student);

    expect(t.course).toBe(course);
    expect(rule).not.toHaveBeenCalled();
    expect(connection).not.toHaveBeenCalled();
    expect(inContext).not.toHaveBeenCalled();
  });

  it('existing placement without contextId learns it from the launch; with one already, no save', async () => {
    const old = stubExisting({});
    await ltiTarget.resolveTarget(claimsFor('lms-7'), platform, student);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(old.id, { $set: { contextId: 'lms-7' } });
    expect(old.contextId).toBe('lms-7');

    await ltiTarget.resolveTarget(claimsFor('lms-8'), platform, student);
    expect(old.contextId).toBe('lms-7');
    expect(update).toHaveBeenCalledTimes(1);
    expect(old.save, 'a save would move lastUpdated').not.toHaveBeenCalled();
  });

  it('existing placement, launch without a usable context id: no save', async () => {
    const old = stubExisting({});
    await ltiTarget.resolveTarget(claimsFor(''), platform, student);
    expect(update).not.toHaveBeenCalled();
    expect(old.save).not.toHaveBeenCalled();
    expect(old.contextId).toBeUndefined();
  });

  it('existing placement still resolves when saving the context id fails', async () => {
    stubExisting({});
    update.mockImplementation(() => Promise.reject(new Error('write failed')));

    const t = await ltiTarget.resolveTarget(claimsFor('lms-7'), platform, student);

    expect(t.course).toBe(course);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('no trinket_course at all: { course: null } without "refused"', async () => {
    const t = await ltiTarget.resolveTarget(claimsFor('lms-7', {}), platform, student);
    expect(t).toEqual({ course: null });
  });
});

// Identifiers count only when they are non-empty strings, and a topic only when
// it belongs to the course being attached to.
describe('ltiTarget.resolveTarget: identifiers and topics', () => {
  const Lesson = require('../../lib/models/lesson');

  beforeEach(() => {
    platform = { id: 'lti11:ids-' + uid() };
    course   = { id: 'course-' + uid(), ownerSlug: 'teacher', slug: 'physics-1', lessons: ['lesson-mine'] };
    rlId     = 'rl-' + uid();
    vi.spyOn(Course, 'findById').mockImplementation((id) => Promise.resolve(id === course.id ? course : null));
    vi.spyOn(Lesson, 'findById').mockImplementation((id) => Promise.resolve({ id, slug: 'slug-' + id, materials: [] }));
  });
  afterEach(() => vi.restoreAllMocks());

  const rowsForPlatform = () =>
    Promise.resolve(LtiResourceLink.model.find({ platformId: platform.id })).then((rows) => rows.length);

  function claimsWithLinkId(linkId, custom) {
    const c = claimsFor('lms-7', custom);
    c[LTI + 'resource_link'] = { id: linkId };
    return c;
  }

  it.each([
    ['an object',   { $ne: null }],
    ['an array',    ['rl-a']],
    ['a number',    7],
    ['empty',       ''],
    ['missing',     undefined]
  ])('resource link id that is %s: no existing placement is looked up and the rule decides', async (label, linkId) => {
    await seedRow({ contextId: 'lms-other' });
    const find = vi.spyOn(LtiResourceLink, 'findByLink');

    const t = await ltiTarget.resolveTarget(claimsWithLinkId(linkId), platform, student);

    expect(t).toEqual({ course: null, refused: 'not-connected' });
    expect(find).not.toHaveBeenCalled();
    expect(await rowsForPlatform()).toBe(1);
  });

  it('unusable resource link id, launcher owns the course: resolves without saving a row', async () => {
    const find = vi.spyOn(LtiResourceLink, 'findByLink');

    const t = await ltiTarget.resolveTarget(claimsWithLinkId({ $ne: null }), platform, owner);

    expect(t.course).toBe(course);
    expect(t.targetType).toBe('course');
    expect(find).not.toHaveBeenCalled();
    expect(await rowsForPlatform()).toBe(0);
  });

  it('trinket_course that is not a non-empty string: { course: null } without "refused"', async () => {
    for (const value of [{ $ne: null }, ['c1'], 42, '']) {
      const t = await ltiTarget.resolveTarget(claimsFor('lms-7', { trinket_course: value }), platform, owner);
      expect(t).toEqual({ course: null });
    }
    expect(Course.findById).not.toHaveBeenCalled();
  });

  it('trinket_assignment, trinket_topic and trinket_page that are not strings are treated as absent', async () => {
    const t = await ltiTarget.resolveTarget(claimsFor('lms-7', {
      trinket_course: course.id,
      trinket_assignment: { $ne: null }, trinket_topic: ['lesson-mine'], trinket_page: 9
    }), platform, owner);

    expect(t.targetType).toBe('course');
    const rec = await savedRow();
    expect(rec.targetType).toBe('course');
    expect(rec.targetId).toBe(course.id);
    expect(Lesson.findById).not.toHaveBeenCalled();
  });

  it('new placement with a topic that is not in the course: a plain course placement, topic not read', async () => {
    const t = await ltiTarget.resolveTarget(
      claimsFor('lms-7', { trinket_course: course.id, trinket_topic: 'lesson-elsewhere' }), platform, owner);

    expect(t.course).toBe(course);
    expect(t.targetType).toBe('course');
    expect(t.topic).toBeUndefined();
    const rec = await savedRow();
    expect(rec.targetType).toBe('course');
    expect(rec.targetId).toBe(course.id);
    expect(rec.lessonSlug).toBeUndefined();
    expect(Lesson.findById).not.toHaveBeenCalled();
  });

  it('new placement with a topic in the course: resolves and saves the topic', async () => {
    const t = await ltiTarget.resolveTarget(
      claimsFor('lms-7', { trinket_course: course.id, trinket_topic: 'lesson-mine' }), platform, owner);

    expect(t.targetType).toBe('topic');
    expect(t.topic).toEqual({ lessonSlug: 'slug-lesson-mine' });
    const rec = await savedRow();
    expect(rec.targetType).toBe('topic');
    expect(rec.targetId).toBe('lesson-mine');
  });
});
