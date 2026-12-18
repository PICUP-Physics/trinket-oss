// Each write path copies only the listed fields from the request, so unlisted keys never reach the model layer.

var USER_SIGNUP = Object.freeze(['email', 'password', 'fullname', 'username']);
var USER_PROFILE = Object.freeze(['name', 'avatar', 'username']);
var TRINKET_CREATE = Object.freeze(['code', 'lang', 'name', 'displayOnly', 'assets', 'settings', '_origin_id']);
var TRINKET_FORK = Object.freeze(['code', 'name', 'description', 'assets', 'settings', '_origin_id']);
var TRINKET_UPDATE = Object.freeze(['code', 'assets', 'settings', 'name', 'description', 'published']);

// Returns a new object holding only the listed keys of payload that are present and not undefined.
function pick(payload, fields) {
  var out = {};
  if (!payload) return out;
  for (var i = 0; i < fields.length; i++) {
    var key = fields[i];
    if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined) {
      out[key] = payload[key];
    }
  }
  return out;
}

module.exports = {
  pick: pick,
  USER_SIGNUP: USER_SIGNUP,
  USER_PROFILE: USER_PROFILE,
  TRINKET_CREATE: TRINKET_CREATE,
  TRINKET_FORK: TRINKET_FORK,
  TRINKET_UPDATE: TRINKET_UPDATE
};
