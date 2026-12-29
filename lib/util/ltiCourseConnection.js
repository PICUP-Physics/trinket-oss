// Decides whether a launching user may start a new LMS placement on a trinket
// course: either they manage the course, or the course is already connected to
// the same LMS course on the same platform.
var LtiCourseConnection = require('../models/ltiCourseConnection');
var LtiResourceLink     = require('../models/ltiResourceLink');

// The trinket course's own owner or admin. The LMS role plays no part.
function managesCourse(user, course) {
  if (!user || !course) return false;
  if (user.username && course.ownerSlug === user.username) return true;
  return !!user.hasPermission('manage-course-access', 'course', { id: course.id });
}

// The context id exactly as the launch delivered it, so it matches what other
// records stored: no trimming or conversion. Null unless it is a string with at
// least one non-whitespace character.
function usableContextId(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function orNotFound(query) {
  return Promise.resolve(query).catch(function(err) {
    console.log('lti: could not look up a course connection:', err && err.message);
    return null;
  });
}

// A connection record, or an existing placement from the same LMS course,
// connects the two.
function isConnected(platformId, contextId, courseId) {
  var context = usableContextId(contextId);
  if (!context) return Promise.resolve(false);

  return Promise.all([
    orNotFound(LtiCourseConnection.findConnection(platformId, context, courseId)),
    orNotFound(LtiResourceLink.findInContext(platformId, context, courseId))
  ]).then(function(found) {
    return !!(found[0] || found[1]);
  });
}

function mayStartPlacement(options) {
  if (managesCourse(options.user, options.course)) {
    return Promise.resolve({ allowed: true, by: 'manager' });
  }
  if (!options.user || !options.course) return Promise.resolve({ allowed: false, by: null });

  return isConnected(options.platformId, options.contextId, options.course.id).then(function(connected) {
    return { allowed: connected, by: connected ? 'connected' : null };
  });
}

// Never rejects. Resolves 'saved' when this call saved the record, 'exists' when
// it was already there, 'no-context' when there is no LMS course to record, and
// 'failed' when the lookup or the save did not work.
function connect(platformId, contextId, courseId, userId) {
  var context = usableContextId(contextId);
  if (!context) return Promise.resolve('no-context');

  return Promise.resolve(LtiCourseConnection.findConnection(platformId, context, courseId))
    .then(function(existing) {
      if (existing) return 'exists';
      var record = new LtiCourseConnection({
        platformId : platformId,
        contextId  : context,
        courseId   : courseId,
        createdBy  : userId
      });
      return Promise.resolve(record.save()).then(function() { return 'saved'; });
    })
    .catch(function(err) {
      console.log('lti: could not record a course connection:', err && err.message);
      return 'failed';
    });
}

module.exports = {
  managesCourse     : managesCourse,
  usableContextId   : usableContextId,
  isConnected       : isConnected,
  mayStartPlacement : mayStartPlacement,
  connect           : connect
};
