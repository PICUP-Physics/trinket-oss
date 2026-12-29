// Records that a trinket course is connected to an LMS course (the launch's
// context) on a platform. New placements from that LMS course may then attach to
// the trinket course.
var model = require('./model');

var schema = {
  platformId : { type: String, required: true },
  contextId  : { type: String, required: true },
  courseId   : { type: String, required: true },
  createdBy  : { type: String }    // the user who made the connection
};

function findConnection(platformId, contextId, courseId) {
  return this.model.findOne({ platformId: platformId, contextId: contextId, courseId: courseId });
}

var LtiCourseConnection = model.create('LtiCourseConnection', {
  schema: schema,
  classMethods: { findConnection: findConnection }
}).publicModel;

module.exports = LtiCourseConnection;
