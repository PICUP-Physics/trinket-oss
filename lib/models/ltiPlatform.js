// LTI 1.3 platform registration — one record per LMS instance (each issues trinket its own
// client_id). trinket's own Tool keypair/JWKS is single and shared across all platforms; only
// the platform registration is per-instance. See docs/lti/LTI-SPEC.md §10.
var model = require('./model');

var schema = {
  issuer        : { type: String, required: true },  // platform `iss` (OIDC issuer)
  clientId      : { type: String, required: true },  // client_id this platform issued to trinket
  authLoginUrl  : { type: String, required: true },  // platform OIDC authorization endpoint
  authTokenUrl  : { type: String },                  // platform OAuth2 token endpoint (later: AGS)
  jwksUrl       : { type: String, required: true },  // platform public keys (verify launch JWT)
  deploymentIds : { type: [String], default: [] },   // one client_id may be deployed several times
  name          : { type: String },                  // human label (e.g. "UIndy Canvas")
  // lets a launch be linked to an existing non-admin account with the same email (§8.2)
  linkAccountsByEmail : { type: Boolean, default: false },
  status        : { type: String, default: 'pending' }, // 'pending' | 'active'; launches honored only when 'active'
  registeredVia : { type: String },                     // 'dynamic' (Dynamic Registration) | 'manual' (seed script)
  productFamily : { type: String },                     // e.g. 'canvas', 'moodle' (from platform config)
  initiatedByEmail : { type: String },                  // approved instructor who generated the reg token
  // Optional overrides for ltiGradebookUrl patterns. When absent, built-in patterns for the
  // productFamily are used. Set these for LMS types not yet in the built-in table.
  gradebookUrlPattern:        { type: String },         // e.g. '{issuer}/grades?course={contextId}'
  gradebookStudentUrlPattern: { type: String }          // e.g. '{issuer}/grades?course={contextId}&user={sub}'
};

// Look up a registered platform by issuer (and client_id when provided). A launch identifies
// the platform by `iss`; when the client_id is also known, match both to disambiguate multiple
// registrations under one issuer.
function findByIssuer(issuer, clientId, cb) {
  if (typeof clientId === 'function') { cb = clientId; clientId = undefined; }
  var query = { issuer: issuer };
  if (clientId) query.clientId = clientId;
  return this.model.findOne(query, cb);
}

// True if this platform has registered the given deployment_id (launch validation §7.2 step 6).
function knowsDeployment(deploymentId) {
  return Array.isArray(this.deploymentIds) && this.deploymentIds.indexOf(deploymentId) >= 0;
}

// Record a deployment_id, only if not already present (idempotent — avoids a needless write on
// every re-launch from an already-known deployment). Writes deploymentIds alone, so an older copy
// of the platform cannot overwrite other fields. cb(err, platform).
function addDeployment(deploymentId, cb) {
  var self = this;
  if (!Array.isArray(self.deploymentIds)) self.deploymentIds = [];
  if (self.deploymentIds.indexOf(deploymentId) >= 0) return cb(null, self);
  Promise.resolve(LtiPlatform.findByIdAndUpdate(
    self.id, { $addToSet: { deploymentIds: deploymentId } }, { new: true }
  )).then(function () {
    self.deploymentIds.push(deploymentId);
    cb(null, self);
  }, cb);
}

var LtiPlatform = model.create('LtiPlatform', {
  schema: schema,
  classMethods: {
    findByIssuer: findByIssuer
  },
  objectMethods: {
    knowsDeployment: knowsDeployment,
    addDeployment: addDeployment
  },
  publicSpec: {
    id: true, issuer: true, clientId: true, name: true
  }
}).publicModel;

module.exports = LtiPlatform;
