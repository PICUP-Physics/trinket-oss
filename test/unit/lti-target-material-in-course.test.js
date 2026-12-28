'use strict';

// ltiTarget.resolveTarget: a new link uses the named page or assignment as its
// target only when the course contains it. When every lesson of the course was
// read and none lists the material, the launch opens the course page and nothing
// is saved, so the next launch checks again.
const Course          = require('../../lib/models/course');
const Lesson          = require('../../lib/models/lesson');
const Material        = require('../../lib/models/material');
const LtiResourceLink = require('../../lib/models/ltiResourceLink');
const ltiTarget       = require('../../lib/util/ltiTarget');

const LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
const AGS = 'https://purl.imsglobal.org/spec/lti-ags/claim/';
const uid = () => Math.random().toString(36).slice(2, 10);

// The course owner, so a placement with no saved row may start.
const teacher  = { username: 'teacher', hasPermission: () => false };
const lineitem = 'https://lms.example/lineitems/1';

let platform, course, rlId, lessons, materials;

function claimsFor(custom) {
  const c = {};
  c[LTI + 'resource_link'] = { id: rlId };
  c[LTI + 'context'] = { id: 'ctx-1' };
  c[LTI + 'custom'] = Object.assign({ trinket_course: course.id }, custom);
  c[AGS + 'endpoint'] = { lineitem: lineitem };
  return c;
}

function launch(custom) {
  return ltiTarget.resolveTarget(claimsFor(custom), platform, teacher);
}

function savedRow() {
  return LtiResourceLink.findByLink(platform.id, rlId);
}

describe('ltiTarget.resolveTarget: a new link and the course contents', () => {
  beforeEach(() => {
    platform = { id: 'lti11:in-course-' + uid() };
    course   = { id: 'course-' + uid(), ownerSlug: 'teacher', slug: 'physics-1', lessons: ['l1'] };
    rlId     = 'rl-' + uid();
    lessons   = { l1: { id: 'l1', slug: 'chapter-3', materials: ['m7'] } };
    materials = { m7: { id: 'm7', slug: 'momentum-lab' } };
    vi.spyOn(Course, 'findById').mockImplementation((id) => Promise.resolve(id === course.id ? course : null));
    vi.spyOn(Lesson, 'findById').mockImplementation((id) => Promise.resolve(lessons[id] || null));
    vi.spyOn(Material, 'findById').mockImplementation((id) => Promise.resolve(materials[id] || null));
  });
  afterEach(() => vi.restoreAllMocks());

  async function expectCoursePageOnly(t) {
    expect(t.course).toBe(course);
    expect(t.targetType).toBe('course');
    expect(t.assignment).toBeFalsy();
    expect(t.page).toBeFalsy();
    expect(t.topic).toBeFalsy();
    expect(await savedRow()).toBeFalsy();
    expect(Material.findById).not.toHaveBeenCalled();
  }

  it('an assignment in the course is saved as an assignment link with its coordinates', async () => {
    const t = await launch({ trinket_assignment: 'm7' });

    expect(t.targetType).toBe('assignment');
    expect(t.assignment).toEqual({ materialId: 'm7', lessonSlug: 'chapter-3', materialSlug: 'momentum-lab' });
    const rec = await savedRow();
    expect(rec.targetType).toBe('assignment');
    expect(rec.targetId).toBe('m7');
    expect(rec.agsLineItemUrl).toBe(lineitem);
    expect(rec.lessonSlug).toBe('chapter-3');
    expect(rec.materialSlug).toBe('momentum-lab');
  });

  it('an assignment that no lesson of the course lists opens the course page and saves nothing', async () => {
    await expectCoursePageOnly(await launch({ trinket_assignment: 'm-other' }));
  });

  it('a page that no lesson of the course lists opens the course page and saves nothing', async () => {
    await expectCoursePageOnly(await launch({ trinket_page: 'm-other' }));
  });

  it('an assignment not in the course does not give way to the page or topic also named', async () => {
    await expectCoursePageOnly(await launch({ trinket_assignment: 'm-other', trinket_page: 'm7', trinket_topic: 'l1' }));
  });

  it('a course with no lessons counts as not in the course', async () => {
    course.lessons = [];

    await expectCoursePageOnly(await launch({ trinket_assignment: 'm7' }));
  });

  it('a lesson whose document is gone counts as read', async () => {
    course.lessons = ['l-gone', 'l1'];

    await expectCoursePageOnly(await launch({ trinket_assignment: 'm-other' }));
  });

  it('a material moved between lessons during the scan is found on the next launch', async () => {
    course.lessons = ['lA', 'lB'];
    // The material is moving from lesson B to lesson A: A is read before it
    // arrives, B after it has left.
    lessons.lA = { id: 'lA', slug: 'chapter-a', materials: [] };
    lessons.lB = { id: 'lB', slug: 'chapter-b', materials: [] };

    await expectCoursePageOnly(await launch({ trinket_assignment: 'm7' }));

    lessons.lA = { id: 'lA', slug: 'chapter-a', materials: ['m7'] };
    const t = await launch({ trinket_assignment: 'm7' });

    expect(t.targetType).toBe('assignment');
    const rec = await savedRow();
    expect(rec.targetType).toBe('assignment');
    expect(rec.targetId).toBe('m7');
    expect(rec.lessonSlug).toBe('chapter-a');
    expect(rec.materialSlug).toBe('momentum-lab');
    expect(rec.agsLineItemUrl).toBe(lineitem);
  });

  it('a link whose material is not in the course is checked again on each launch', async () => {
    await launch({ trinket_assignment: 'm-other' });
    await launch({ trinket_assignment: 'm-other' });

    expect(Lesson.findById).toHaveBeenCalledTimes(2);
    expect(await savedRow()).toBeFalsy();
  });

  it('when a lesson read fails the link is saved as named', async () => {
    course.lessons = ['l-broken', 'l1'];
    Lesson.findById.mockImplementation((id) => id === 'l-broken'
      ? Promise.reject(new Error('read failed'))
      : Promise.resolve(lessons[id] || null));

    const t = await launch({ trinket_assignment: 'm-other' });

    expect(t.targetType).toBe('assignment');
    const rec = await savedRow();
    expect(rec.targetType).toBe('assignment');
    expect(rec.targetId).toBe('m-other');
    expect(rec.agsLineItemUrl).toBe(lineitem);
    expect(rec.lessonSlug).toBeFalsy();
    expect(rec.materialSlug).toBeFalsy();
  });

  it('a read failure does not hide a match', async () => {
    course.lessons = ['l-broken', 'l1'];
    Lesson.findById.mockImplementation((id) => id === 'l-broken'
      ? Promise.reject(new Error('read failed'))
      : Promise.resolve(lessons[id] || null));

    const t = await launch({ trinket_assignment: 'm7' });

    expect(t.targetType).toBe('assignment');
    expect(t.assignment).toEqual({ materialId: 'm7', lessonSlug: 'chapter-3', materialSlug: 'momentum-lab' });
    expect((await savedRow()).lessonSlug).toBe('chapter-3');
  });

  it('the scan makes no more reads than before', async () => {
    course.lessons = ['l0', 'l1', 'l2'];
    lessons.l0 = { id: 'l0', slug: 'chapter-2', materials: [] };
    lessons.l2 = { id: 'l2', slug: 'chapter-4', materials: [] };

    await launch({ trinket_assignment: 'm7' });

    expect(Lesson.findById).toHaveBeenCalledTimes(2);
    expect(Material.findById).toHaveBeenCalledTimes(1);
  });
});
