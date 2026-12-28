// Resolve a launch to its trinket target (LTI-SPEC §6): a persisted LtiResourceLink mapping,
// else the `trinket_course` (+ optional `trinket_assignment`) custom parameters, else nothing.
// A placement with no saved row starts only when the launching user manages that course, or the
// course is already connected to the same LMS course (ltiCourseConnection).
// The course is the enrollment unit; when the launch targets an assignment we also resolve the
// assignment's course-page coordinates (lessonSlug + materialSlug) so the handler can land the
// user on the authored assignment page (instructions + embedded trinket) at
// /{ownerSlug}/courses/{slug}#/{lessonSlug}/{materialSlug} instead of the bare course.
// Returns Promise<{ course, targetType, assignment? } | { course: null }
//                 | { course: null, refused: 'not-connected' }>.
var Course          = require('../models/course');
var Lesson          = require('../models/lesson');
var Material        = require('../models/material');
var LtiResourceLink = require('../models/ltiResourceLink');
var ltiCourseConnection = require('./ltiCourseConnection');

// Map a trinket_assignment material id to its course-page coordinates: find the lesson that
// contains it (scan the course's lessons, short-circuiting on the hit) and read both slugs.
// Runs at most once per resource link — the slugs are cached on the LtiResourceLink afterwards,
// so steady-state launches never re-scan (CLAUDE.md Firestore-cost rule).
// Note this never inspects the material's TYPE — it just locates a material
// within the course and returns its coordinates. That is why a page (#13) can
// reuse it unchanged: an assignment and a page differ in whether they carry a
// line item, not in how they are addressed.
// Returns Promise<{ where, detail }>. `where` is 'course' when a lesson of the
// course lists the material, 'elsewhere' when every lesson was read and none
// does, and 'unknown' when it was not found but a lesson read failed. `detail` is
// { materialId, lessonSlug, materialSlug }, or null when there are no
// coordinates to give.
function locateMaterial(course, materialId) {
  if (!course || !materialId) return Promise.resolve({ where: 'unknown', detail: null });
  var mid = String(materialId);
  var lessonIds = (course.lessons || []).map(String);
  var readFailed = false;
  function findLesson(i) {
    if (i >= lessonIds.length) return Promise.resolve(null);
    return Promise.resolve(Lesson.findById(lessonIds[i])).then(function(lesson) {
      var has = lesson && (lesson.materials || []).map(String).indexOf(mid) >= 0;
      return has ? lesson : findLesson(i + 1);
    }, function() {
      readFailed = true;
      return findLesson(i + 1);
    });
  }
  function inCourse(detail) { return { where: 'course', detail: detail }; }
  return findLesson(0).then(function(lesson) {
    if (!lesson) return { where: readFailed ? 'unknown' : 'elsewhere', detail: null };
    if (!lesson.slug) return inCourse(null);
    return Promise.resolve(Material.findById(materialId)).then(function(m) {
      return inCourse((m && m.slug)
        ? { materialId: mid, lessonSlug: lesson.slug, materialSlug: m.slug }
        : null);
    }, function() { return inCourse(null); });
  });
}

// The coordinates alone: Promise<{ materialId, lessonSlug, materialSlug } | null>.
function resolveMaterial(course, materialId) {
  return locateMaterial(course, materialId).then(function(found) { return found.detail; });
}

// Map a trinket_topic lesson id to its course-page coordinates. A bare lesson
// fragment (#/{lessonSlug}) is NOT routable by the course SPA (its param routes
// are all two-segment /:lessonSlug/:materialSlug), so a topic launch is landed
// on the topic's FIRST material page (#/{lessonSlug}/{materialSlug}) — the same
// two-segment shape assignment launches use, which the SPA routes for both the
// instructor (courseEditor) and student (courseView) apps. Falls back to just
// the lessonSlug for an empty topic (no materials). Cached on the resource link.
// Returns Promise<{ lessonSlug, materialSlug? } | null>.
function resolveTopic(lessonId) {
  if (!lessonId) return Promise.resolve(null);
  return Promise.resolve(Lesson.findById(lessonId)).then(function(lesson) {
    if (!lesson || !lesson.slug) return null;
    var firstMaterialId = (lesson.materials || [])[0];
    if (!firstMaterialId) {
      return { lessonSlug: lesson.slug };
    }
    return Promise.resolve(Material.findById(firstMaterialId)).then(function(m) {
      return (m && m.slug)
        ? { lessonSlug: lesson.slug, materialSlug: m.slug }
        : { lessonSlug: lesson.slug };
    }, function() { return { lessonSlug: lesson.slug }; });
  }, function() { return null; });
}

// Write a re-resolved material's slugs back onto a pre-fix LtiResourceLink so the
// NEXT launch of that link takes the cached branch instead of repeating the lesson
// scan (one read per lesson + the material read) on every launch. Best-effort like
// the bootstrap persist: resolution succeeds whether or not the write does. Only
// writes when the resolve produced BOTH slugs — a missing material leaves the record
// untouched. The record already carries every other field bootstrap persists
// (platform/link/context/course/targetType/targetId; agsLineItemUrl is write-once on
// first launch), so after this it is identical to a freshly created one.
// Returns Promise<coords> (the input, unchanged).
function healSlugs(existing, coords) {
  if (!coords || !coords.lessonSlug || !coords.materialSlug) return Promise.resolve(coords);
  existing.lessonSlug   = coords.lessonSlug;
  existing.materialSlug = coords.materialSlug;
  function done() { return coords; }
  return Promise.resolve().then(function() { return existing.save(); }).then(done, done);
}

// Record which LMS course a saved placement belongs to, for rows that do not say
// yet. One write, once per row, and best-effort like healSlugs.
// Only that field is written, so lastUpdated stays as it was:
// findAssignmentLink chooses the most recently touched placement.
function healContextId(existing, contextId) {
  if (existing.contextId || !contextId) return Promise.resolve();
  // Kept on the document too, so a later slug save carries it.
  existing.contextId = contextId;
  function done() {}
  return Promise.resolve().then(function() {
    return LtiResourceLink.findByIdAndUpdate(existing.id, { $set: { contextId: contextId } });
  }).then(done, done);
}

var LTI = 'https://purl.imsglobal.org/spec/lti/claim/';
var AGS = 'https://purl.imsglobal.org/spec/lti-ags/claim/';

// Ids and custom parameters arrive from the launch; only a non-empty string names
// anything.
function nonEmptyString(value) {
  return typeof value === 'string' && value ? value : undefined;
}

function resolveTarget(claims, platform, user) {
  var rl     = claims[LTI + 'resource_link'] || {};
  var ctx    = claims[LTI + 'context'] || {};
  var custom = claims[LTI + 'custom'] || {};
  var resourceLinkId = nonEmptyString(rl.id);
  var contextId = ltiCourseConnection.usableContextId(ctx.id);
  // Without a resource link id there is no placement to look up or to save.
  var lookup = resourceLinkId ? LtiResourceLink.findByLink(platform.id, resourceLinkId) : null;

  return Promise.resolve(lookup).then(function(existing) {
    // 1. previously-resolved mapping
    if (existing && existing.courseId) {
      return Promise.resolve(Course.findById(existing.courseId)).then(function(course) {
        if (!course) return { course: null };
        return healContextId(existing, contextId).then(function() { return resolveExisting(course); });
      });
      function resolveExisting(course) {
        var targetType = existing.targetType || 'course';
        if (targetType === 'topic') {
          // cached slugs → no scan; pre-fix records (lessonSlug but no materialSlug, from before
          // first-material landing existed) re-resolve best-effort so existing topic links start
          // landing on the topic's first page without recreating them in the LMS.
          if (existing.lessonSlug && existing.materialSlug) {
            return { course: course, targetType: 'topic', topic: { lessonSlug: existing.lessonSlug, materialSlug: existing.materialSlug } };
          }
          return resolveTopic(existing.targetId).then(function(topic) {
            return { course: course, targetType: 'topic', topic: topic || { lessonSlug: existing.lessonSlug } };
          });
        }
        if (targetType === 'page') {
          // Same shape as an assignment (a page is a material without a line item).
          // Records persisted before the page branch existed (#13) carry the targetId
          // but no slugs, so re-resolve those best-effort rather than recreating the link.
          if (existing.lessonSlug && existing.materialSlug) {
            return { course: course, targetType: 'page', page: {
              materialId: existing.targetId, lessonSlug: existing.lessonSlug, materialSlug: existing.materialSlug
            } };
          }
          return resolveMaterial(course, existing.targetId).then(function(page) {
            return healSlugs(existing, page);
          }).then(function(page) {
            return { course: course, targetType: 'page', page: page };
          });
        }
        if (targetType !== 'assignment') return { course: course, targetType: targetType };
        // cached slugs → no scan; older records (pre-cache) fall back to a best-effort re-resolve
        if (existing.lessonSlug && existing.materialSlug) {
          return { course: course, targetType: targetType, assignment: {
            materialId: existing.targetId, lessonSlug: existing.lessonSlug, materialSlug: existing.materialSlug
          } };
        }
        return resolveMaterial(course, existing.targetId).then(function(assignment) {
          return healSlugs(existing, assignment);
        }).then(function(assignment) {
          return { course: course, targetType: targetType, assignment: assignment };
        });
      }
    }
    // 2. bootstrap from the custom param, then persist (incl. the resolved slugs)
    var courseId = nonEmptyString(custom.trinket_course);
    if (!courseId) return { course: null };
    return Promise.resolve(Course.findById(courseId)).then(function(course) {
      if (!course) return { course: null };
      return ltiCourseConnection.mayStartPlacement({
        user: user, course: course, platformId: platform.id, contextId: contextId
      }).then(function(rule) {
        if (!rule.allowed) return { course: null, refused: 'not-connected' };
        return startPlacement(course);
      });
    });

    function startPlacement(course) {
      var assignmentId = nonEmptyString(custom.trinket_assignment);
      // A topic counts only when it is one of this course's lessons.
      var topicId      = nonEmptyString(custom.trinket_topic);
      if (topicId && (course.lessons || []).map(String).indexOf(topicId) < 0) topicId = undefined;
      // A page link (#13) addresses a specific material that is NOT gradable.
      // Same coordinates as an assignment, no line item.
      var pageId       = nonEmptyString(custom.trinket_page);
      var endpoint     = claims[AGS + 'endpoint'] || {};
      // A page or assignment is the target only when the course contains it.
      var namedId      = assignmentId || pageId;
      var locatedP     = namedId ? locateMaterial(course, namedId) : Promise.resolve(null);
      var targetType;
      var detailP = locatedP.then(function(located) {
        // No detail: nothing is saved for this launch, so the next one checks again.
        if (located && located.where === 'elsewhere') {
          console.log('[ltiTarget] bootstrap: the named material is not in this course; opening the course page', { courseId: course.id, materialId: namedId, resourceLinkId: resourceLinkId });
          return null;
        }
        targetType = assignmentId ? 'assignment'
                   : (pageId ? 'page' : (topicId ? 'topic' : 'course'));
        console.log('[ltiTarget] bootstrap', { targetType: targetType, assignmentId: assignmentId, lineitem: endpoint.lineitem || null, scope: endpoint.scope || null });
        if (assignmentId) return { assignment: located.detail };
        if (pageId)       return { page: located.detail };
        if (topicId)      return resolveTopic(topicId).then(function(t) { return { topic: t }; });
        return {};
      });
      return detailP.then(function(detail) {
        if (!detail) return { course: course, targetType: 'course' };
        var assignment = detail.assignment, topic = detail.topic, page = detail.page;
        function resolved() {
          return { course: course, targetType: targetType, assignment: assignment, topic: topic, page: page };
        }
        if (!resourceLinkId) return resolved();
        var rec = new LtiResourceLink({
          platformId: platform.id, resourceLinkId: resourceLinkId, courseId: course.id,
          targetType: targetType,
          targetId:   assignmentId ? String(assignmentId)
                    : (pageId ? String(pageId) : (topicId ? String(topicId) : course.id)),
          agsLineItemUrl: assignmentId ? endpoint.lineitem : undefined,
          lessonSlug:   assignment ? assignment.lessonSlug
                      : (page ? page.lessonSlug : (topic ? topic.lessonSlug : undefined)),
          materialSlug: assignment ? assignment.materialSlug
                      : (page ? page.materialSlug : (topic ? topic.materialSlug : undefined))
        });
        if (contextId) rec.contextId = contextId;
        // best-effort persist; resolution still succeeds if the write fails
        return Promise.resolve(rec.save()).then(resolved, resolved);
      });
    }
  });
}

module.exports = { resolveTarget: resolveTarget };
