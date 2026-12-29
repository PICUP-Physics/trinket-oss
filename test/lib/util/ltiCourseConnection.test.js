'use strict';

// Who may start a new LMS placement on a course: someone who manages the course,
// or anyone once the course is connected to that LMS course on that platform.
const connection          = require('../../../lib/util/ltiCourseConnection');
const LtiCourseConnection = require('../../../lib/models/ltiCourseConnection');
const LtiResourceLink     = require('../../../lib/models/ltiResourceLink');

// These tests make a save fail by replacing save on the model's prototype. A
// Firestore document carries its own save, which that does not reach, so they
// run on Mongo only. A failed lookup takes the same path and runs on both.
const FIRESTORE = process.env.TEST_DB_BACKEND === 'firestore';

const PLATFORM = 'https://lms.example';
const CONTEXT = 'context-1';
const uniq = () => Math.random().toString(36).slice(2, 10);

async function makeUser(name) {
  const id = name + '-' + uniq();
  const user = new User({ email: id + '@x.edu', username: id, fullname: name });
  await user.save();
  return user;
}

async function makeCourse(owner) {
  const course = new Course({ name: 'connection course ' + uniq(), _owner: owner, ownerSlug: owner.username });
  await course.save();
  await course.addUser(owner, ['course-owner']);
  return course;
}

function connectionCount() {
  return Promise.resolve(LtiCourseConnection.model.find({})).then((rows) => rows.length);
}

function spyOnFinders() {
  return [
    vi.spyOn(LtiCourseConnection, 'findConnection'),
    vi.spyOn(LtiResourceLink, 'findInContext')
  ];
}

describe('ltiCourseConnection', () => {
  let owner, other, course;

  beforeEach(async () => {
    owner = await makeUser('owner');
    other = await makeUser('other');
    course = await makeCourse(owner);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('managesCourse: true for the owner by ownerSlug', async () => {
    // no role on the user document: ownership alone decides
    const bare = await makeUser('bare');
    const owned = new Course({ name: 'bare course ' + uniq(), _owner: bare, ownerSlug: bare.username });
    await owned.save();

    expect(connection.managesCourse(bare, owned)).toBe(true);
  });

  it('managesCourse: true for a user with manage-course-access on that course', async () => {
    await course.addUser(other, ['course-admin']);

    expect(connection.managesCourse(other, course)).toBe(true);
  });

  it("managesCourse: false for a course-student, for another course's admin, for no user", async () => {
    const student = await makeUser('student');
    await course.addUser(student, ['course-student']);
    const elsewhere = await makeCourse(await makeUser('elsewhere'));
    await elsewhere.addUser(other, ['course-admin']);

    expect(connection.managesCourse(student, course)).toBe(false);
    expect(connection.managesCourse(other, course)).toBe(false);
    expect(connection.managesCourse(null, course)).toBe(false);
    expect(connection.managesCourse(owner, null)).toBe(false);
  });

  it('usableContextId: returns a padded id unchanged; null for a non-string', () => {
    expect(connection.usableContextId(' ctx-1 ')).toBe(' ctx-1 ');
    for (const value of [42, { id: 'ctx-1' }, ['ctx-1']]) {
      expect(connection.usableContextId(value)).toBeNull();
    }
  });

  it('isConnected: true when a resource link row stores a padded context id and the launch delivers the same padded id', async () => {
    await new LtiResourceLink({
      platformId: PLATFORM, resourceLinkId: 'rl-' + uniq(), contextId: ' ctx-1 ', courseId: course.id
    }).save();

    expect(await connection.isConnected(PLATFORM, ' ctx-1 ', course.id)).toBe(true);
  });

  it('isConnected: true when a connection record matches all three fields', async () => {
    await new LtiCourseConnection({ platformId: PLATFORM, contextId: CONTEXT, courseId: course.id }).save();

    expect(await connection.isConnected(PLATFORM, CONTEXT, course.id)).toBe(true);
  });

  it('isConnected: true when a resource link row matches all three fields', async () => {
    await new LtiResourceLink({
      platformId: PLATFORM, resourceLinkId: 'rl-' + uniq(), contextId: CONTEXT, courseId: course.id
    }).save();

    expect(await connection.isConnected(PLATFORM, CONTEXT, course.id)).toBe(true);
  });

  it('isConnected: false when only platform and course match (different context)', async () => {
    await new LtiCourseConnection({ platformId: PLATFORM, contextId: CONTEXT, courseId: course.id }).save();
    await new LtiResourceLink({
      platformId: PLATFORM, resourceLinkId: 'rl-' + uniq(), contextId: CONTEXT, courseId: course.id
    }).save();

    expect(await connection.isConnected(PLATFORM, 'context-2', course.id)).toBe(false);
  });

  it.each([
    ['connection record', () => new LtiCourseConnection({ platformId: PLATFORM, contextId: CONTEXT, courseId: course.id })],
    ['resource link row', () => new LtiResourceLink({
      platformId: PLATFORM, resourceLinkId: 'rl-' + uniq(), contextId: CONTEXT, courseId: course.id })]
  ])('isConnected: a %s does not count for another platform or another course', async (label, build) => {
    await build().save();
    const otherCourse = await makeCourse(other);

    expect(await connection.isConnected(PLATFORM, CONTEXT, course.id)).toBe(true);
    expect(await connection.isConnected('https://other-lms.example', CONTEXT, course.id)).toBe(false);
    expect(await connection.isConnected(PLATFORM, CONTEXT, otherCourse.id)).toBe(false);
  });

  it('isConnected: a lookup that fails is logged and counts as not found', async () => {
    vi.spyOn(LtiCourseConnection, 'findConnection').mockImplementation(() => Promise.reject(new Error('index missing')));
    vi.spyOn(LtiResourceLink, 'findInContext').mockImplementation(() => Promise.resolve(null));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await connection.isConnected(PLATFORM, CONTEXT, course.id)).toBe(false);
    expect(log).toHaveBeenCalledWith('lti: could not look up a course connection:', 'index missing');
  });

  it("isConnected: false and runs no query when the context id is undefined, null, '' or whitespace", async () => {
    await new LtiResourceLink({ platformId: PLATFORM, resourceLinkId: 'rl-' + uniq(), courseId: course.id }).save();
    const spies = spyOnFinders();

    for (const contextId of [undefined, null, '', '   ']) {
      expect(await connection.isConnected(PLATFORM, contextId, course.id)).toBe(false);
    }
    spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  });

  it('mayStartPlacement: manager is allowed without any query', async () => {
    const spies = spyOnFinders();

    const result = await connection.mayStartPlacement({
      user: owner, course: course, platformId: PLATFORM, contextId: CONTEXT
    });

    expect(result).toEqual({ allowed: true, by: 'manager' });
    spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  });

  it('mayStartPlacement: non-manager in a connected LMS course is allowed, by "connected"', async () => {
    await connection.connect(PLATFORM, CONTEXT, course.id, owner.id);

    const result = await connection.mayStartPlacement({
      user: other, course: course, platformId: PLATFORM, contextId: CONTEXT
    });

    expect(result).toEqual({ allowed: true, by: 'connected' });
  });

  it('mayStartPlacement: non-manager in an unconnected LMS course is refused', async () => {
    await connection.connect(PLATFORM, 'context-2', course.id, owner.id);

    const result = await connection.mayStartPlacement({
      user: other, course: course, platformId: PLATFORM, contextId: CONTEXT
    });

    expect(result).toEqual({ allowed: false, by: null });
  });

  it('mayStartPlacement: no user is refused even in a connected LMS course', async () => {
    await connection.connect(PLATFORM, CONTEXT, course.id, owner.id);
    const spies = spyOnFinders();

    for (const user of [undefined, null]) {
      const result = await connection.mayStartPlacement({
        user: user, course: course, platformId: PLATFORM, contextId: CONTEXT
      });
      expect(result).toEqual({ allowed: false, by: null });
    }
    spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  });

  it('connect: saves one record; a second call saves nothing', async () => {
    expect(await connection.connect(PLATFORM, CONTEXT, course.id, owner.id)).toBe('saved');
    expect(await connection.connect(PLATFORM, CONTEXT, course.id, other.id)).toBe('exists');

    expect(await connectionCount()).toBe(1);
    const saved = await LtiCourseConnection.findConnection(PLATFORM, CONTEXT, course.id);
    expect(saved.createdBy).toBe(owner.id);
  });

  it('connect: does nothing without a context id', async () => {
    for (const contextId of [undefined, null, '', '   ']) {
      expect(await connection.connect(PLATFORM, contextId, course.id, owner.id)).toBe('no-context');
    }

    expect(await connectionCount()).toBe(0);
  });

  it("connect: a lookup that fails resolves 'failed'", async () => {
    vi.spyOn(LtiCourseConnection, 'findConnection').mockImplementation(() => Promise.reject(new Error('read failed')));
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await connection.connect(PLATFORM, CONTEXT, course.id, owner.id)).toBe('failed');
    expect(await connectionCount()).toBe(0);
  });

  it.skipIf(FIRESTORE)("connect: a save that fails resolves 'failed'", async () => {
    vi.spyOn(LtiCourseConnection.model.prototype, 'save').mockImplementation(() => Promise.reject(new Error('write failed')));
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await connection.connect(PLATFORM, CONTEXT, course.id, owner.id)).toBe('failed');
    expect(await connectionCount()).toBe(0);
  });
});
