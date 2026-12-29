// LTI 1.3 Tool endpoints. v1: launch + SSO (docs/lti/LTI-SPEC.md). JWKS (milestone 1) + OIDC login init
// (milestone 2); /lti/launch follows.
var crypto      = require('crypto');
var querystring = require('querystring');
var Boom        = require('@hapi/boom');
var config      = require('config');
var ltiKeys     = require('../util/ltiKeys');
var ltiState    = require('../util/ltiState');
var ltiDeepLinkCtx = require('../util/ltiDeepLinkCtx');
var ltiVerify   = require('../util/ltiVerify');
var ltiNonceStore = require('../util/ltiNonceStore');
var ltiProvision  = require('../util/ltiProvision');
var ltiConnect    = require('../util/ltiConnect');
var LtiUserIdentity = require('../models/ltiUserIdentity');
var ltiTarget     = require('../util/ltiTarget');
var ltiRoles      = require('../util/ltiRoles');
var ltiInstructorAuthority = require('../util/ltiInstructorAuthority');
var ltiRegistration = require('../util/ltiRegistration');
var ltiDeepLinking  = require('../util/ltiDeepLinking');
var lti11DeepLinking = require('../util/lti11DeepLinking');
var LtiPlatform = require('../models/ltiPlatform');
var LtiConsumer = require('../models/ltiConsumer');
var lti11Verify = require('../util/lti11Verify');
var publicHostname = require('../util/publicHostname');
var LtiRegistrationToken = require('../models/ltiRegistrationToken');
var Course   = require('../models/course');
var Lesson   = require('../models/lesson');
var Material = require('../models/material');
var Trinket  = require('../models/trinket');
var ltiReview = require('../util/ltiReview');
var submissionView = require('../util/submissionView');
var ltiNotifySubmission = require('../util/ltiNotifySubmission');
var LtiOutcome = require('../models/ltiOutcome');

var LTI = 'https://purl.imsglobal.org/spec/lti/claim/';

// ---------------------------------------------------------------------------
// LTI 1.1 launch (SPIKE — see feat/lti11-launch). Legacy platforms (WileyPLUS-
// hosted Canvas, Developer-Key-gated institutional Canvas) let instructors
// self-install only 1.1 key/secret tools, so this accepts a basic-lti-launch
// on the SAME /lti/launch URL and funnels into the same provisioning,
// enrollment, and landing logic as 1.3. Deliberately NO grade passback: 1.1
// Basic Outcomes carries only a numeric score, which cannot express trinket's
// needs-grading model.
// ---------------------------------------------------------------------------
// A deep-link context token presented by a signed-in user other than the one who
// launched it (#217, review finding 2). Rendered directly rather than as Boom 403:
// this route has no fail page, so Boom would land on the generic 50x page and lose
// the one thing the instructor needs to know — which account to sign in with.
function mismatchPage(request, reply) {
  return reply().view('lti/deep-link-mismatch.html', {
    siteName : (config.app && config.app.siteName) || 'Trinket'
  }).code(403);
}

// Sec-Fetch-Dest is sent by every current browser; an LMS dialog is an iframe.
function isFramed(request) {
  var dest = request.headers['sec-fetch-dest'];
  return dest === 'iframe' || dest === 'frame';
}

// The relay id pairs a "Continue in a new tab" page (listening in the LMS frame)
// with the tab it opened, so the tab's selection can be POSTed to the LMS from
// inside the frame (#217). Opaque, URL-safe, and validated on every read so it can
// be echoed into markup and a channel name without further thought.
var RELAY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
function relayIdFrom(value) {
  return (typeof value === 'string' && RELAY_ID_RE.test(value)) ? value : null;
}

// Hand the LMS return to the frame instead of auto-submitting it here: see
// lib/views/lti/deep-link-relay.html. `fields` is exactly what the return form
// would have carried. JSON goes into a <script type="application/json"> block, so
// the only characters that could break out are escaped.
function relayPage(request, reply, relayId, returnUrl, fields) {
  var json = JSON.stringify({ type: 'lti-dl-return', id: relayId, url: returnUrl, fields: fields })
    .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return reply().view('lti/deep-link-relay.html', {
    payloadJson : json,
    siteName    : (config.app && config.app.siteName) || 'Trinket'
  });
}

// First launch, no account yet: connect one or continue with a separate one.
// `launch` is what continueLaunch needs to pick this launch up again.
function choicePage(reply, person, launch) {
  return reply().view('lti/connect-choice.html', {
    launch     : ltiConnect.seal('launch', Object.assign({ id: ltiConnect.newId(), person: person }, launch)),
    relayId    : ltiConnect.newId(),
    connection : person.connection,
    email      : person.email,
    siteName   : (config.app && config.app.siteName) || 'Trinket'
  }).header('Cache-Control', 'no-store');
}

function connectPage(request, reply, state, code, extra) {
  return reply().view('lti/connect-account.html', Object.assign({
    state    : state,
    username : request.user && request.user.username,
    siteName : (config.app && config.app.siteName) || 'Trinket'
  }, extra)).code(code).header('Cache-Control', 'no-store');
}

// `resumed` is a launch this handler verified earlier, before the person chose.
function handleLti11Launch(request, reply, resumed) {
  var body = resumed ? resumed.body : (request.payload || {});
  var query = resumed ? resumed.query : (request.query || {});
  var key  = body.oauth_consumer_key;
  if (!key) return reply(Boom.badRequest('Missing oauth_consumer_key.'));

  return new Promise(function (resolve) {
    LtiConsumer.findByKey(key, function (err, c) { resolve(err ? null : c); });
  }).then(function (consumer) {
    if (!consumer || consumer.disabled) {
      return reply(Boom.unauthorized('Unknown consumer key.'));
    }

    // The platform signed the URL it POSTed to — the PUBLIC one. Behind a CDN
    // front door request.info.hostname is the backend's own host, so resolve
    // the browser-facing hostname the same way the template layer does.
    var launchUrl = lti11Verify.launchUrlFromRequest(request, config.app.url, publicHostname.resolve);

    // OAuth 1.0a folds query-string parameters into the signature base, and
    // lti11Verify documents that the CALLER merges them ("body + query merged by the
    // caller"). It never did — so any launch URL carrying a query string failed to
    // verify. Merge them; body wins a collision, since the POST is the message.
    var signedParams = Object.assign({}, query, body);
    var verdict = resumed ? { ok: true } : lti11Verify.verify({
      method: 'POST', url: launchUrl, params: signedParams, secret: consumer.secret
    });
    if (!verdict.ok) {
      log.info('[lti11] launch rejected', { key: key, reason: verdict.reason, url: launchUrl });
      return reply(Boom.unauthorized('Invalid launch signature (' + verdict.reason + ').'));
    }

    // Replay protection: one nonce, once, per consumer.
    return (resumed ? Promise.resolve(true) : ltiNonceStore.checkAndRecord('lti11:' + key + ':' + body.oauth_nonce, 600))
      .catch(function () { return true; })   // store trouble must not open a replay hole silently
      .then(function (fresh) {
        if (!fresh) return reply(Boom.unauthorized('Replayed launch.'));

        // Deep linking in 1.1 is the Content-Item Message. Same signed POST, different
        // message type — and the platform tells us where to POST the selection back.
        var isContentItem = body.lti_message_type === 'ContentItemSelectionRequest';
        log.info('[lti11] launch message', {
          lti_message_type: body.lti_message_type,
          content_item_return_url_present: !!body.content_item_return_url,
          launch_presentation_return_url_present: !!body.launch_presentation_return_url,
          selection_directive: body.selection_directive || null,
          accept_media_types: body.accept_media_types || null
        });
        if (body.lti_message_type !== 'basic-lti-launch-request' && !isContentItem) {
          return reply(Boom.badRequest('Unsupported lti_message_type.'));
        }
        if (isContentItem && !body.content_item_return_url) {
          return reply(Boom.badRequest('Missing content_item_return_url.'));
        }
        if (!body.user_id) return reply(Boom.badRequest('Missing user_id.'));

        // Shape the 1.1 POST into the claim structure the 1.3 tail consumes,
        // so provisioning / roles / target / enrollment are shared, not
        // reimplemented. iss is synthesized per consumer key: identities are
        // durable per (key, user_id), matching 1.1's trust model.
        var iss = 'lti11:' + key;
        var roles = String(body.roles || '').split(',').map(function (r) { return r.trim(); }).filter(Boolean);
        var custom = {};
        Object.keys(body).forEach(function (k) {
          if (k.indexOf('custom_') === 0) custom[k.slice(7)] = body[k];
        });
        // Targeting from the launch URL: ...?assignment=<materialId>. A custom field on
        // the tool config is TOOL-WIDE, so every assignment using that tool would point
        // at the same material; the launch URL is stored per placement, so it is the
        // more specific statement and wins. (Deep linking removes the need to hand-write
        // these at all, but the URL form works on any platform, today.)
        var q = query;
        // 'page' too (#13): lti11DeepLinking puts ?page= in the content-item URL because
        // Canvas/WileyPLUS ignore `custom` on 1.1 items — dropping it here lands on the bare course.
        ['course', 'assignment', 'topic', 'page'].forEach(function (k) {
          var val = q[k];
          if (!val) return;
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(val))) return;   // ignore junk, don't 400 a launch
          custom['trinket_' + k] = String(val);
        });
        var claims = {
          iss: iss,
          sub: String(body.user_id),
          email: body.lis_person_contact_email_primary || '',
          name: body.lis_person_name_full ||
                [body.lis_person_name_given, body.lis_person_name_family].filter(Boolean).join(' '),
          // 1.1 sends the parts too. Shaped under the standard OIDC names so
          // provisioning reads one set of claims for both LTI versions.
          given_name:  body.lis_person_name_given  || '',
          family_name: body.lis_person_name_family || '',
        };
        claims[LTI + 'roles'] = roles;
        claims[LTI + 'custom'] = custom;
        claims[LTI + 'resource_link'] = { id: String(body.resource_link_id || '') };
        claims[LTI + 'deployment_id'] = 'lti11';
        var platformShim = { id: iss, issuer: iss, name: consumer.name || ('LTI 1.1: ' + key),
                             ownerUserId: consumer.ownerUserId, lti11: true,
                             linkAccountsByEmail: consumer.linkAccountsByEmail === true };

        var email = (claims.email || '').toLowerCase();
        var lmsTeacher = ltiRoles.isTeacherRole(claims[LTI + 'roles']);
        return ltiInstructorAuthority.resolveInstructor({ email: email, lmsTeacher: lmsTeacher })
          .catch(function () { return false; })   // fail closed
          .then(function (isInstructor) {
            var courseRole = (lmsTeacher && isInstructor) ? 'course-admin' : 'course-student';
            return ltiProvision.provisionUser(claims, platformShim, { isInstructor: isInstructor, askFirst: !resumed }).then(function (user) {
              // Content-Item (deep linking): establish the session and hand off to the SAME
              // picker 1.3 uses. Only the entry point and the response format differ per
              // version; the instructor's choice is identical, so the UI is shared.
              if (isContentItem) {
                request.yar.reset();
                request.yar._logIn(user, function () {});
                request.yar.set('ltiDeepLink', {
                  version: '1.1',
                  // Store the KEY, not the secret — the secret is re-read from the consumer
                  // record at selection time rather than parked in a session.
                  consumerKey: key,
                  deep_link_return_url: body.content_item_return_url,
                  data: body.data,
                  acceptMultiple: String(body.accept_multiple) === 'true',
                  // 1.1 gives no reliable signal for WHICH placement launched us — Canvas's
                  // resource_selection and assignment_selection look alike on the wire — so
                  // offer both and let the instructor choose, as we do for Moodle/D2L in 1.3.
                  mode: 'both',
                  assignmentAllowed: true
                });
                // Also carry the context in the URL: in an LMS iframe the cookie backing
                // this session is refused by the browser, so the session alone cannot
                // survive to the next request (#217).
                var ctx11 = ltiDeepLinkCtx.sign(request.yar.get('ltiDeepLink'), user.id);
                return reply().redirect('/lti/deep-link'
                  + (ctx11 ? '?ctx=' + encodeURIComponent(ctx11) : ''));
              }
              // Basic Outcomes coordinates. This is the ONLY channel back to a 1.1
              // platform — there is no AGS here — so without these two values we can
              // never tell the LMS a submission exists. Captured on every launch
              // (platforms reissue sourcedids) and strictly best-effort: gradebook
              // bookkeeping must never fail a student's launch.
              if (body.lis_result_sourcedid && body.lis_outcome_service_url) {
                Promise.resolve(LtiOutcome.record({
                  platformId    : iss,
                  resourceLinkId: String(body.resource_link_id || ''),
                  userId        : String(user.id),
                  sourcedId     : String(body.lis_result_sourcedid),
                  serviceUrl    : String(body.lis_outcome_service_url)
                })).then(function () {
                  // We now hold this student's coordinates for this placement.
                  // If they already submitted this assignment, that submission
                  // was unreportable when they made it — 1.1 needs a
                  // per-(student, placement) sourcedid and we had none — so the
                  // LMS grader has been showing "nothing submitted" over real
                  // work. Announce it now.
                  //
                  // Deliberately on EVERY graded launch, not only the one that
                  // first captures the token: a student who clicked their
                  // assignment before this code shipped has nothing new about
                  // their token, and gating on novelty would skip them forever.
                  // notifyOnCoordinates is idempotent via the marker it leaves
                  // on the submission.
                  //
                  // Deliberately NOT called here: the repair needs the
                  // LtiResourceLink row, and on a placement's FIRST launch that
                  // row does not exist yet -- ltiTarget.resolveTarget bootstraps
                  // it further down. Calling it here reported nothing on that
                  // first launch and made the student click twice, which is
                  // exactly the shape this fix exists to remove (an instructor
                  // deep-links work students have already submitted). It runs
                  // after resolveTarget instead; see below.
                  return null;
                }).catch(function (e) {
                  log.error('[lti11] outcome capture failed (best-effort):', e && e.message);
                });
              }
              // Review launch: the LMS relaunched us at the URL it stored as a
              // basic_lti_launch submission, so the id rides in the request rather than a
              // claim — as ?submission= on this launch path, or in the path itself for
              // submissions Canvas stored before #14. No resource_link travels with a
              // review launch, so resolveTarget cannot help here.
              var reviewId = resumed ? resumed.reviewId : ltiReview.targetFromRequest(request, signedParams);
              if (reviewId) {
                return Promise.resolve(Trinket.findById(reviewId)).then(function (sub) {
                  if (!sub) return reply(Boom.notFound('Submission not found.'));
                  if (!ltiReview.canReview(user, sub)) {
                    return reply(Boom.forbidden('Not authorized to review this submission.'));
                  }
                  request.yar.reset();
                  request.yar._logIn(user, function () {});
                  return reply().redirect(ltiReview.redirectPath(sub));
                });
              }
              return ltiTarget.resolveTarget(claims, platformShim).then(function (target) {
                var redirectPath = '/welcome';
                var enrollP = Promise.resolve();
                if (target.course) {
                  redirectPath = '/' + target.course.ownerSlug + '/courses/' + target.course.slug;
                  var isOwner = target.course.ownerSlug === user.username;
                  if (!isOwner) {
                    enrollP = Promise.resolve(target.course.addUser(user, [courseRole]))
                      .then(function (res) {
                        if (res && res.alreadyListed) {
                          var ctxRoles = user.getByContext('course:' + target.course.id);
                          var currentRole = ctxRoles && ctxRoles.roles && ctxRoles.roles[0];
                          if (ltiRoles.shouldUpdateCourseRole(currentRole, courseRole)) {
                            return target.course.updateRole(user, courseRole);
                          }
                        }
                        return Promise.resolve();
                      });
                  }
                  // Land on the chosen content, exactly as the 1.3 launch does.
                  // Only the assignment case existed here (#13): a topic link
                  // resolved fine upstream and was then dropped, leaving the user
                  // on the bare course page — which for an instructor is the
                  // course's first page, often a hidden admin page. Reported on
                  // WileyPLUS (1.1 only) and not reproducible on Brightspace (1.3),
                  // because 1.3 had the branch and 1.1 did not.
                  if (target.page && target.page.lessonSlug && target.page.materialSlug) {
                    redirectPath += '#/' + target.page.lessonSlug + '/' + target.page.materialSlug;
                  } else if (target.assignment && target.assignment.lessonSlug && target.assignment.materialSlug) {
                    redirectPath += '#/' + target.assignment.lessonSlug + '/' + target.assignment.materialSlug;
                  } else if (target.topic && target.topic.lessonSlug) {
                    // The topic's first page. A bare lesson fragment is not routable
                    // by the course SPA, so an empty topic keeps the course page.
                    if (target.topic.materialSlug) {
                      redirectPath += '#/' + target.topic.lessonSlug + '/' + target.topic.materialSlug;
                    }
                  }
                }
                // The placement's LtiResourceLink exists by now -- resolveTarget
                // creates it on a first launch -- so the late-coordinate repair
                // can find it. Still best-effort and un-awaited: bookkeeping must
                // never fail or delay a student's launch.
                if (body.lis_result_sourcedid && body.lis_outcome_service_url) {
                  Promise.resolve(ltiNotifySubmission.notifyOnCoordinates(
                    iss, String(body.resource_link_id || ''), String(user.id),
                    String(body.lis_result_sourcedid)
                  )).catch(function (e) {
                    log.error('[lti11] late-coordinate repair failed (best-effort):', e && e.message);
                  });
                }
                return enrollP.then(function () {
                  request.yar.reset();
                  request.yar._logIn(user, function () {});
                  request.yar.flash('requested', user.username);
                  return reply().redirect(redirectPath);
                });
              });
            });
          });
      });
  }).catch(function (e) {
    if (e && e.askFirst) {
      return choicePage(reply, e.person, {
        version: '1.1', body: body, query: query,
        reviewId: ltiReview.targetFromRequest(request, Object.assign({}, query, body))
      });
    }
    log.error('[lti11] launch failed:', e && e.message);
    return reply(Boom.badImplementation('LTI 1.1 launch failed.'));
  });
}

var DL  = 'https://purl.imsglobal.org/spec/lti-dl/claim/';
var NONCE_TTL_SECONDS = 600;  // matches the 5-min state TTL with headroom

module.exports = {

  // GET /lti/jwks — the Tool's public keys, so platforms can verify trinket-signed JWTs
  // (Deep Linking / AGS later). Body must be exactly { keys: [...] }, so use reply() (raw JSON)
  // rather than request.success() (which would add a `flash` key).
  // GET /lti11/config.xml[?course=<id>] — Canvas "+ App → By URL" fetches this
  // cartridge and pre-fills launch URL, title, PRIVACY LEVEL, and the
  // trinket_course custom field, so an instructor pastes only three things
  // (config URL, key, secret) and cannot misconfigure the rest. Contains no
  // secrets — safe to serve unauthenticated, like jwks.
  // Dedicated 1.1 launch endpoint (see configXml11 for why it is distinct from
  // /lti/launch). Same handler; the shared /lti/launch dispatch is kept for
  // tolerance / already-installed tools.
  launch11: function(request, reply) {
    return handleLti11Launch(request, reply);
  },

  // GET /lti/review-panel/{trinketId} — the instructor's feedback UI as a page of its
  // own, so it can be rendered inside an LMS grader pane. This is where a review
  // launch lands. The directive it hosts is the same one the course dashboard uses,
  // unchanged; only the chrome differs.
  //
  // Authorization happens HERE, not in the client: reaching this page is the check.
  reviewPanel: function(request, reply) {
    return Promise.resolve(Trinket.findById(request.params.trinketId)).then(function (sub) {
      if (!sub) return reply(Boom.notFound('Submission not found.'));
      if (!ltiReview.canReview(request.user, sub)) {
        return reply(Boom.forbidden('Not authorized to review this submission.'));
      }
      // The panel needs the LESSON too: the client builds a real Restangular element
      // from course -> lesson -> material so `material.customPOST(..., 'feedback')`
      // resolves to POST /api/courses/{c}/lessons/{l}/materials/{m}/feedback. Faking
      // the parentResource chain was enough to READ submissions and not enough to
      // SEND feedback — customPOST is a Restangular method a plain object lacks.
      function lessonOwning(course, materialId) {
        var ids = ((course && course.lessons) || []).map(String);
        var mid = String(materialId);
        function step(i) {
          if (i >= ids.length) { return Promise.resolve(null); }
          return Promise.resolve(Lesson.findById(ids[i])).then(function (lesson) {
            var has = lesson && (lesson.materials || []).map(String).indexOf(mid) >= 0;
            return has ? lesson : step(i + 1);
          }, function () { return step(i + 1); });
        }
        return step(0);
      }

      return Promise.all([
        Promise.resolve(Material.findById(sub.materialId)),
        Promise.resolve(Course.findById(sub.courseId)).then(function (course) {
          return lessonOwning(course, sub.materialId);
        }, function () { return null; })
      ]).then(function (found) {
        var material = found[0], lesson = found[1];
        var view = submissionView.toSubmissionView(sub);
        // trinketSubmissions.getUserSubmissionsForMaterial(user, material) reads
        // user.userId and material.parentResource.parentResource.id — shape the
        // course dashboard gets free from Restangular. Send the ids so the panel
        // can supply the same thing without pulling in the whole course app.
        view.userId = ltiNotifySubmission.creatorId(sub._creator);
        return request.success({
          courseId  : String(sub.courseId || ''),
          lessonId  : lesson ? String(lesson.id) : '',
          material  : material && material.toJSON ? material.toJSON() : (material || null),
          submission: view
        });
      });
    });
  },

  configXml11: function(request, reply) {
    var course = (request.query && request.query.course) || '';
    // Title/description are operator-supplied and land inside XML elements, so they
    // are ESCAPED rather than pattern-restricted — a deploy name may legitimately
    // contain punctuation. Naming matters because Canvas lists tools by title, and a
    // deploy carrying both a 1.3 and a 1.1 tool otherwise shows two indistinguishable
    // "Trinket" entries in the picker dialog. Manual-entry installs can be named but
    // get NO placements (Canvas reads placements only from this XML), so the title has
    // to be settable here or operators must choose between a name and a picker.
    function xmlEscape(v) {
      return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    }
    var q0 = request.query || {};
    var title = xmlEscape(String(q0.title || 'Trinket').slice(0, 80));
    var description = xmlEscape(String(q0.description ||
      'Write and run Python and Web VPython in the browser.').slice(0, 300));
    if (course && !/^[A-Za-z0-9_-]{1,64}$/.test(course)) {
      return reply(Boom.badRequest('Invalid course id.'));
    }
    // A DEDICATED /lti11/launch URL — distinct from the 1.3 /lti/launch — so a
    // Canvas that has BOTH a trinket 1.3 tool and a 1.1 tool matches a
    // module-item launch to the right one by URL (they collided on a shared
    // URL otherwise, binding the item to the 1.3 tool). See launch11.
    var launchUrl = lti11Verify.launchUrlFromRequest(request, config.app.url, publicHostname.resolve)
      .replace(/\/lti11\/config\.xml$/, '/lti11/launch');
    var custom = course
      ? '  <blti:custom>\n    <lticm:property name="trinket_course">' + course + '</lticm:property>\n  </blti:custom>\n'
      : '';
    var xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<cartridge_basiclti_link xmlns="http://www.imsglobal.org/xsd/imslticc_v1p0"\n' +
      '    xmlns:blti="http://www.imsglobal.org/xsd/imsbasiclti_v1p0"\n' +
      '    xmlns:lticm="http://www.imsglobal.org/xsd/imslticm_v1p0"\n' +
      '    xmlns:lticp="http://www.imsglobal.org/xsd/imslticp_v1p0">\n' +
      '  <blti:title>' + title + '</blti:title>\n' +
      '  <blti:description>' + description + '</blti:description>\n' +
      '  <blti:launch_url>' + launchUrl + '</blti:launch_url>\n' +
      custom +
      '  <blti:extensions platform="canvas.instructure.com">\n' +
      '    <lticm:property name="privacy_level">public</lticm:property>\n' +
      // Deep-linking placements. Both point at the launch URL: the Content-Item
      // message is dispatched by lti_message_type, not by a separate endpoint.
      '    <lticm:options name="resource_selection">\n' +
      '      <lticm:property name="url">' + launchUrl + '</lticm:property>\n' +
      '      <lticm:property name="message_type">ContentItemSelectionRequest</lticm:property>\n' +
      '      <lticm:property name="text">' + title + '</lticm:property>\n' +
      '      <lticm:property name="enabled">true</lticm:property>\n' +
      '      <lticm:property name="selection_width">900</lticm:property>\n' +
      '      <lticm:property name="selection_height">600</lticm:property>\n' +
      '    </lticm:options>\n' +
      '    <lticm:options name="assignment_selection">\n' +
      '      <lticm:property name="url">' + launchUrl + '</lticm:property>\n' +
      '      <lticm:property name="message_type">ContentItemSelectionRequest</lticm:property>\n' +
      '      <lticm:property name="text">' + title + '</lticm:property>\n' +
      '      <lticm:property name="enabled">true</lticm:property>\n' +
      '      <lticm:property name="selection_width">900</lticm:property>\n' +
      '      <lticm:property name="selection_height">600</lticm:property>\n' +
      '    </lticm:options>\n' +
      '  </blti:extensions>\n' +
      '</cartridge_basiclti_link>\n';
    return reply(xml).type('application/xml').header('Cache-Control', 'no-store');
  },

  jwks: function(request, reply) {
    var jwk = ltiKeys.getPublicJwk();
    if (!jwk) {
      // Not configured yet — serve an empty (but valid) key set, uncached.
      return reply({ keys: [] }).type('application/json').header('Cache-Control', 'no-store');
    }
    return reply({ keys: [jwk] })
      .type('application/json')
      .header('Cache-Control', 'public, max-age=3600');
  },

  // GET /lti/register — the LMS opens this with ?reg_token (trinket's gate) plus the IMS params
  // ?openid_configuration (the platform's config URL) and ?registration_token (the platform's bearer).
  // Validate reg_token, fetch the platform config, render a confirm page. No record is created here.
  registerInit: function(request, reply) {
    var q = request.query || {};
    var rawToken      = q.reg_token;
    var openidCfgUrl  = q.openid_configuration;
    var platformToken = q.registration_token || '';
    if (!rawToken || !openidCfgUrl) {
      return request.fail({ message: 'Missing registration parameters.' });
    }
    // Do NOT `return` this Mongoose query — it also takes a callback, and the
    // hapi-20 handler shim .then()s a returned thenable, double-executing it
    // ("Query was already executed") on the Mongo backend (Firestore tolerates it).
    // The callback drives request.success/fail and the shim captures that. See the
    // trinketByOwnerAndSlug comment in lib/util/helpers.js for the same pattern.
    LtiRegistrationToken.findByHash(LtiRegistrationToken.hashToken(rawToken), function(err, token) {
      if (err) return request.fail({ message: 'Registration lookup failed.' });
      if (!token || !token.isValid()) {
        return request.fail({ message: 'This registration link is invalid, expired, or already used.' });
      }
      return ltiRegistration.fetchPlatformConfig(openidCfgUrl).then(function(openidConfig) {
        return request.success({
          regToken:             rawToken,
          openidConfiguration:  openidCfgUrl,
          registrationToken:    platformToken,
          issuer:               openidConfig.issuer,
          label:                token.label || openidConfig.issuer
        });
      }).catch(function(e) {
        return request.fail({ message: 'Could not read the LMS configuration: ' + e.message });
      });
    });
  },

  // POST /lti/register — the LMS-admin confirm form. Re-validate reg_token, POST the tool-config to
  // the platform, persist a PENDING platform, consume the token, return the IMS close page.
  registerComplete: function(request, reply) {
    var b = request.payload || {};
    var rawToken      = b.reg_token;
    var openidCfgUrl  = b.openid_configuration;
    var platformToken = b.registration_token || '';
    if (!rawToken || !openidCfgUrl) {
      return request.fail({ message: 'Missing registration parameters.' });
    }
    // Do NOT `return` this Mongoose query — it also takes a callback, and the
    // hapi-20 handler shim .then()s a returned thenable, double-executing it
    // ("Query was already executed") on the Mongo backend (Firestore tolerates it).
    // The callback drives request.success/fail and the shim captures that. See the
    // trinketByOwnerAndSlug comment in lib/util/helpers.js for the same pattern.
    LtiRegistrationToken.findByHash(LtiRegistrationToken.hashToken(rawToken), function(err, token) {
      if (err) return request.fail({ message: 'Registration lookup failed.' });
      if (!token || !token.isValid()) {
        return request.fail({ message: 'This registration link is invalid, expired, or already used.' });
      }
      return ltiRegistration.fetchPlatformConfig(openidCfgUrl)
        .then(function(openidConfig) {
          return ltiRegistration.register(openidConfig, platformToken).then(function(registrationResponse) {
            var fields   = ltiRegistration.toPlatformFields(openidConfig, registrationResponse);
            var platform = new LtiPlatform({
              issuer:            fields.issuer,
              clientId:          fields.clientId,
              authLoginUrl:      fields.authLoginUrl,
              authTokenUrl:      fields.authTokenUrl,
              jwksUrl:           fields.jwksUrl,
              deploymentIds:     fields.deploymentIds,
              name:              fields.name,
              productFamily:     fields.productFamily,
              status:            'pending',
              registeredVia:     'dynamic',
              initiatedByEmail:  token.initiatedByEmail
            });
            return new Promise(function(resolve, reject) {
              platform.save(function(saveErr, savedPlatform) {
                if (saveErr) return reject(saveErr);
                // Consume the token only AFTER a successful save — so the admin can retry on error.
                token.usedAt    = new Date();
                token.platformId = savedPlatform.id;
                Promise.resolve(token.save()).then(function() { resolve(); }, reject);
              });
            });
          });
        })
        .then(function() {
          return request.success({});
        })
        .catch(function(e) {
          // token NOT consumed — admin can retry with the same link
          return request.fail({ message: 'Registration failed: ' + e.message });
        });
    });
  },

  // GET|POST /lti/login — OIDC third-party-initiated login (LTI-SPEC §5, §7.1). The platform
  // sends iss/login_hint/target_link_uri (+ optional client_id, lti_message_hint). We look up
  // the platform, mint a nonce + a stateless signed `state`, and redirect to the platform's
  // authorization endpoint. Params may arrive via query (GET) or form body (POST).
  loginInit: function(request, reply) {
    var p = Object.assign({}, request.query, request.payload);
    var iss           = p.iss;
    var loginHint     = p.login_hint;
    var targetLinkUri = p.target_link_uri;
    var clientId      = p.client_id;        // optional; disambiguates multiple regs per issuer
    var messageHint   = p.lti_message_hint; // optional; opaque, echoed back to the platform

    if (!iss || !loginHint || !targetLinkUri) {
      return reply(Boom.badRequest('Missing required LTI login parameters (iss, login_hint, target_link_uri).'));
    }

    // Do NOT `return` this Mongoose query — callback + returned thenable double-
    // executes via the hapi-20 shim ("Query was already executed") on Mongo. Same
    // fix as registerInit/Complete above; the callback drives reply.
    LtiPlatform.findByIssuer(iss, clientId, function(err, platform) {
      if (err) return reply(Boom.badImplementation(err.message));
      if (!platform) return reply(Boom.badRequest('Unknown LTI issuer: ' + iss));
      if (platform.status && platform.status !== 'active') {
        return reply(Boom.badRequest('This LMS registration is pending Trinket admin approval.'));
      }

      var nonce = crypto.randomBytes(32).toString('base64url');
      var state;
      try {
        state = ltiState.sign({ nonce: nonce, iss: iss, clientId: platform.clientId, target: targetLinkUri });
      } catch (e) {
        return reply(Boom.badImplementation('LTI signing key not configured'));
      }

      var params = {
        scope         : 'openid',
        response_type : 'id_token',
        response_mode : 'form_post',
        prompt        : 'none',
        client_id     : platform.clientId,
        redirect_uri  : config.url + '/lti/launch',
        login_hint    : loginHint,
        state         : state,
        nonce         : nonce
      };
      if (messageHint) params.lti_message_hint = messageHint;

      var sep = platform.authLoginUrl.indexOf('?') >= 0 ? '&' : '?';
      return reply().redirect(platform.authLoginUrl + sep + querystring.stringify(params));
    });
  },

  // POST /lti/launch — the platform form-POSTs { state, id_token } here. Validate everything
  // (LTI-SPEC §7.2) before reading identity. v1/milestone 3 stops after validation; provisioning,
  // session, and target resolution land in later milestones.
  // `resumed` is a launch verified here earlier, before the person chose (see choicePage).
  launch: function(request, reply, resumed) {
    var body       = request.payload || {};

    // LTI 1.1 launches arrive on this same URL as an OAuth1-signed form POST —
    // no OIDC, no id_token. Dispatch on payload shape (see handleLti11Launch).
    if (body.lti_message_type === 'basic-lti-launch-request' && !body.id_token) {
      return handleLti11Launch(request, reply);
    }

    var stateToken = body.state;
    var idToken    = body.id_token;
    if (!resumed && (!stateToken || !idToken)) {
      return reply(Boom.badRequest('Missing state or id_token.'));
    }

    // 1. state: our own signed token (CSRF + nonce binding), unstored.
    var state;
    try { state = resumed ? resumed.state : ltiState.verify(stateToken); }
    catch (e) { return reply(Boom.badRequest('Invalid or expired state.')); }

    // Do NOT `return` this Mongoose query (see loginInit above — double-executes
    // on Mongo via the hapi-20 shim). The callback drives reply.
    LtiPlatform.findByIssuer(state.iss, state.cid, function(err, platform) {
      if (err) return reply(Boom.badImplementation(err.message));
      if (!platform) return reply(Boom.badRequest('Unknown LTI issuer: ' + state.iss));
      if (platform.status && platform.status !== 'active') {
        return reply(Boom.badRequest('This LMS registration is pending Trinket admin approval.'));
      }

      // 2. id_token: verify signature against the platform JWKS + iss/aud/exp (jose seam).
      (resumed ? Promise.resolve(resumed.claims) : ltiVerify.verifyLaunchToken(idToken, platform))
        .then(function(claims) {
          // 3. nonce binds the id_token to our login request.
          if (!claims.nonce || claims.nonce !== state.nonce) {
            throw Boom.badRequest('nonce mismatch.');
          }
          // 4. deployment: must be present; auto-record an unknown one (Dynamic Registration often
          //    omits deployment_id until the admin deploys). Safe — the id_token is already verified
          //    against this platform's JWKS, and the platform is admin-activated (status gate above).
          var deploymentId = claims[LTI + 'deployment_id'];
          if (!deploymentId) {
            throw Boom.badRequest('Missing deployment_id.');
          }
          var ensureDeployment = platform.knowsDeployment(deploymentId)
            ? Promise.resolve()
            : new Promise(function (res, rej) { platform.addDeployment(deploymentId, function (e) { return e ? rej(e) : res(); }); });
          return ensureDeployment.then(function () {
          // 5. message type + version.
          var messageType = claims[LTI + 'message_type'];
          if (messageType !== 'LtiResourceLinkRequest' && messageType !== 'LtiDeepLinkingRequest') {
            throw Boom.badRequest('Unsupported message_type.');
          }
          if (claims[LTI + 'version'] !== '1.3.0') {
            throw Boom.badRequest('Unsupported LTI version.');
          }
          // 6. replay protection (only now, after the token is proven valid).
          return (resumed ? Promise.resolve(true) : ltiNonceStore.checkAndRecord(claims.nonce, NONCE_TTL_SECONDS)).then(function(fresh) {
            if (!fresh) throw Boom.badRequest('Replayed launch (nonce already used).');

            if (messageType === 'LtiDeepLinkingRequest') {
              var dlSettings = claims[DL + 'deep_linking_settings'] || {};
              // Picker mode detection by LMS product family (tool_platform claim). Both Canvas AND
              // Moodle omit accept_lineitem, so that flag can't tell them apart — use the family:
              //  - Canvas exposes TWO deep-linking placements that signal intent via accept_multiple
              //    (assignment_selection:false -> assignment; link_selection:true -> content). Lock to
              //    it so a Canvas user can't pick the wrong mode.
              //  - Moodle / D2L (and any other single-entry LMS) offer ONE generic "Select content"
              //    entry, so the request can't distinguish assignment vs content -> offer BOTH as tabs.
              var productFamily = ((claims[LTI + 'tool_platform'] || {}).product_family_code || '').toLowerCase();
              var dlMode, assignmentAllowed;
              if (productFamily === 'canvas') {
                dlMode = (dlSettings.accept_multiple === false) ? 'assignment' : 'content';
                assignmentAllowed = (dlMode === 'assignment');
              } else {
                dlMode = 'both';
                assignmentAllowed = true;  // LMS honors the returned lineItem if it supports AGS (normal case)
              }
              // TEMP diagnostic (KEEP until verified on a live Moodle/D2L launch): the platform's
              // product family + deep_linking_settings + our computed mode.
              log.info('[deep-link] settings', {
                product_family_code: (claims[LTI + 'tool_platform'] || {}).product_family_code,
                accept_types: dlSettings.accept_types,
                accept_multiple: dlSettings.accept_multiple,
                accept_lineitem: dlSettings.accept_lineitem,
                deep_link_return_url_present: !!dlSettings.deep_link_return_url,
                mode: dlMode,
                assignmentAllowed: assignmentAllowed
              });
              var email0 = (claims.email || '').toLowerCase();
              var lmsTeacher0 = ltiRoles.isTeacherRole(claims[LTI + 'roles']);
              return ltiInstructorAuthority.resolveInstructor({ email: email0, lmsTeacher: lmsTeacher0 })
                .catch(function () { return false; })
                .then(function (isInstructor0) {
                  return ltiProvision.provisionUser(claims, platform, { isInstructor: isInstructor0, askFirst: !resumed }).then(function (user) {
                    request.yar.reset();
                    request.yar._logIn(user, function () {});
                    request.yar.set('ltiDeepLink', {
                      deep_link_return_url: dlSettings.deep_link_return_url,
                      data: dlSettings.data,
                      // accept_multiple distinguishes Canvas's placements: assignment_selection sends
                      // false (one gradeable item) → show assignments; link_selection sends true →
                      // show whole course + topics. (Canvas omits accept_lineitem, so we can't use it.)
                      acceptMultiple: !!dlSettings.accept_multiple,
                      // mode: 'assignment' | 'content' (Canvas, locked) or 'both' (Moodle/D2L, tabs).
                      // assignmentAllowed gates whether the graded-assignment option is offered.
                      mode: dlMode,
                      assignmentAllowed: assignmentAllowed,
                      deploymentId: deploymentId,
                      platformIss: platform.issuer,
                      platformCid: platform.clientId
                    });
                    // Also carry the context in the URL: in an LMS iframe the cookie
                    // backing this session is refused by the browser, so the session
                    // alone cannot survive to the next request (#217). sign() is null
                    // only without a Tool keypair, which a 1.3 launch cannot reach —
                    // guarded anyway so the URL can never read "?ctx=null".
                    var ctx13 = ltiDeepLinkCtx.sign(request.yar.get('ltiDeepLink'), user.id);
                    return reply().redirect('/lti/deep-link'
                      + (ctx13 ? '?ctx=' + encodeURIComponent(ctx13) : ''));
                  });
                });
            }

            // 7. provision the user (LTI-SPEC §8), resolve the target course, enroll with the
            // authority-intersected role, then establish the trinket session (mirroring POST
            // /api/auth/session: yar.reset + _logIn, callback not awaited, same as auth.js)
            // and land on the course.
            var email      = (claims.email || '').toLowerCase();
            var lmsTeacher = ltiRoles.isTeacherRole(claims[LTI + 'roles']);
            return ltiInstructorAuthority.resolveInstructor({ email: email, lmsTeacher: lmsTeacher })
              .catch(function () { return false; })   // fail closed
              .then(function (isInstructor) {
                var courseRole = (lmsTeacher && isInstructor) ? 'course-admin' : 'course-student';
                return ltiProvision.provisionUser(claims, platform, { isInstructor: isInstructor, askFirst: !resumed }).then(function (user) {
                  return ltiTarget.resolveTarget(claims, platform).then(function (target) {
                    var redirectPath = '/welcome';
                    var enrollP = Promise.resolve();
                    if (target.course) {
                      redirectPath = '/' + target.course.ownerSlug + '/courses/' + target.course.slug;
                      var isOwner = target.course.ownerSlug === user.username;
                      if (!isOwner) {
                        // addUser sets the role for a fresh member and returns { success }.
                        // For an existing member it returns { alreadyListed: true } and leaves
                        // the role unchanged, so we only call updateRole when the stored role
                        // actually differs from the computed one (avoids needless writes on
                        // every re-launch — CLAUDE.md hot-path rule).
                        enrollP = Promise.resolve(target.course.addUser(user, [courseRole]))
                          .then(function (res) {
                            if (res && res.alreadyListed) {
                              var ctxRoles = user.getByContext('course:' + target.course.id);
                              var currentRole = ctxRoles && ctxRoles.roles && ctxRoles.roles[0];
                              if (ltiRoles.shouldUpdateCourseRole(currentRole, courseRole)) {
                                return target.course.updateRole(user, courseRole);
                              }
                              return Promise.resolve();
                            }
                            // Fresh enrolment: addUser already wrote the role.
                            return Promise.resolve();
                          });
                      }
                    }
                    // Assignment-precision landing: drop the user on the authored assignment PAGE
                    // (instructions + embedded trinket) rather than the bare course, so students see
                    // exactly which assignment to do. The page's embed is the submit surface, and
                    // submission -> AGS is keyed off course+material (not the launch session), so
                    // landing here loses nothing for grading. Enrollment above still uses
                    // target.course; falls back to the course path if the slugs didn't resolve.
                    if (target.page && target.page.lessonSlug && target.page.materialSlug) {
                      // A page link (#13) addresses the material the instructor
                      // actually chose. Same two-segment routable shape as an
                      // assignment; the difference is that no line item exists,
                      // so nothing here touches AGS.
                      redirectPath = '/' + target.course.ownerSlug + '/courses/' + target.course.slug +
                        '#/' + target.page.lessonSlug + '/' + target.page.materialSlug;
                    } else if (target.assignment && target.assignment.lessonSlug && target.assignment.materialSlug) {
                      redirectPath = '/' + target.course.ownerSlug + '/courses/' + target.course.slug +
                        '#/' + target.assignment.lessonSlug + '/' + target.assignment.materialSlug;
                    } else if (target.topic && target.topic.lessonSlug) {
                      // Topic landing: the topic's first material page. The bare lesson fragment
                      // (#/{lessonSlug}) isn't routable by the course SPA (all its param routes are
                      // two-segment), so it would bounce to the course root — hence we land on the
                      // first material (#/{lessonSlug}/{materialSlug}), the same routable shape as an
                      // assignment. Only an empty topic (no materials) falls back to the bare lesson.
                      redirectPath = '/' + target.course.ownerSlug + '/courses/' + target.course.slug +
                        '#/' + target.topic.lessonSlug +
                        (target.topic.materialSlug ? '/' + target.topic.materialSlug : '');
                    }
                    var submissionId = ltiReview.parseTarget(claims[LTI + 'target_link_uri']);
                    if (submissionId) {
                      // SpeedGrader's review launch does NOT carry the assignment's resource_link /
                      // trinket_course custom params, so resolveTarget yields target.course=null.
                      // Authorize against the SUBMISSION's own course instead (the grader holds
                      // send-submission-feedback there).
                      return enrollP.then(function () {
                        return Promise.resolve(Trinket.findById(submissionId)).then(function (sub) {
                          if (!sub) return reply(Boom.notFound('Submission not found.'));
                          if (!ltiReview.canReview(user, sub)) {
                            return reply(Boom.forbidden('Not authorized to review this submission.'));
                          }
                          request.yar.reset();
                          request.yar._logIn(user, function () {});
                          return reply().redirect(ltiReview.redirectPath(sub));
                        });
                      });
                    }
                    return enrollP.then(function () {
                      request.yar.reset();
                      request.yar._logIn(user, function () {});
                      request.yar.flash('requested', user.username);
                      return reply().redirect(redirectPath);
                    });
                  });
                });
              });
          });
          }); // end ensureDeployment.then
        })
        .catch(function(e) {
          if (e && e.askFirst) return choicePage(reply, e.person, { version: '1.3', claims: e.claims, state: state });
          if (e && e.isBoom) return reply(e);
          return reply(Boom.unauthorized('Launch verification failed: ' + (e && e.message)));
        });
    });
  },

  // POST /lti/account/start - the choice page's "Sign in to connect": note in this browser's
  // own cookie who is asking, then go on at an address that carries nothing.
  accountStart: function(request, reply) {
    var launch = ltiConnect.open('launch', (request.payload || {}).launch);
    if (!launch || !ltiConnect.fromOurOwnPage(request)) return connectPage(request, reply, 'expired', 403);
    var secure = config.app.plugins.session.cookieOptions.isSecure !== false;
    var person = Object.assign({ check: ltiConnect.newId() }, launch.person);
    return reply().redirect('/lti/account/connect')
      .header('Set-Cookie', ltiConnect.cookieHeader(ltiConnect.seal('connect', person), secure), { append: true });
  },

  // GET /lti/account/connect - sign in if needed, then confirm.
  accountConnectPage: function(request, reply) {
    var person = ltiConnect.fromCookie(request);
    if (!person) return connectPage(request, reply, 'expired', 403);
    if (!request.user) {
      request.yar.set('next', '/lti/account/connect');
      return reply().redirect('/login');
    }
    var refused = ltiConnect.refusal(request.user, person);
    if (refused) return connectPage(request, reply, refused, 403, { email: person.email });
    return connectPage(request, reply, 'confirm', 200, {
      connection: person.connection, name: person.name, email: person.email, check: person.check
    });
  },

  // POST /lti/account/connect - the confirmation. Later launches by this LMS person sign
  // in to the account, so everything is checked again here.
  accountConnect: function(request, reply) {
    var person = ltiConnect.fromCookie(request);
    var check  = (request.payload || {}).check;
    if (!person || check !== person.check || !ltiConnect.fromOurOwnPage(request)) {
      return connectPage(request, reply, 'expired', 403);
    }
    var refused = ltiConnect.refusal(request.user, person);
    if (refused) return connectPage(request, reply, refused, 403, { email: person.email });

    return Promise.resolve(LtiUserIdentity.findByIssSub(person.iss, person.sub)).then(function(existing) {
      if (existing && String(existing.userId) !== String(request.user.id)) {
        return connectPage(request, reply, 'taken', 409);
      }
      var saved = existing ? Promise.resolve() : Promise.resolve(new LtiUserIdentity({
        iss: person.iss, sub: person.sub, userId: request.user.id, email: person.email, name: person.name
      }).save());
      return saved.then(function() {
        log.info('[lti] account connected by its owner', { iss: person.iss, user: request.user.id });
        return connectPage(request, reply, 'connected', 200, { connection: person.connection });
      });
    });
  },

  // POST /lti/account/continue - pick the launch up again: with the account just connected,
  // or with a separate one. It signs its person in, so each launch can be resumed once.
  accountContinue: function(request, reply) {
    var launch = ltiConnect.open('launch', (request.payload || {}).launch);
    if (!launch || !ltiConnect.fromOurOwnPage(request)) return connectPage(request, reply, 'expired', 403);
    return ltiNonceStore.checkAndRecord('lti-connect:' + launch.id, ltiConnect.TTL_SECONDS).then(function(fresh) {
      if (!fresh) return connectPage(request, reply, 'expired', 403);
      if (launch.version === '1.1') return handleLti11Launch(request, reply, launch);
      module.exports.launch(request, reply, launch);
    });
  },

  // POST /lti/deep-link/select — build the content item the instructor chose and return the signed
  // Deep Linking Response for auto-POST back to the platform's deep_link_return_url.
  deepLinkSelect: function(request, reply) {
    var b = request.payload || {};
    // The form carries ctx forward so a selection can still be returned to the LMS
    // when the launch's cookie was refused (#217). A VALID ctx wins over the session
    // copy: the token names WHICH deep-link request is being answered, whereas the
    // session copy is whatever the last launch or picker render in this browser
    // left behind — with two launches in flight that is the wrong one.
    //
    // The token is bound to the user who launched; this route requires a session, so
    // the check always runs here. Someone else's token is refused as such, not as
    // "expired" — the instructor is usually just signed in to a second account.
    var chk = ltiDeepLinkCtx.check(b.ctx, request.user && request.user.id);
    if (chk.mismatch) return mismatchPage(request, reply);
    var dl = chk.dl || request.yar.get('ltiDeepLink');
    if (!dl || !dl.deep_link_return_url) {
      return request.fail({ message: 'Deep linking session expired — relaunch from your LMS.' });
    }
    // One answer per request: once the selection is returned the session copy is
    // spent, so a later ctx-less POST cannot re-answer a stale launch.
    //
    // Reached from the tab the frame's "Continue in a new tab" page opened (a relay
    // id, and top-level): hand the return to the frame instead of posting it from
    // here — the LMS completes its dialog only when the return lands INSIDE the
    // frame. Framed, or without a relay id (the session path), nothing changes.
    var relayId = relayIdFrom(b.relay);
    var done = function (json) {
      request.yar.clear('ltiDeepLink');
      if (relayId && !isFramed(request)) {
        return relayPage(request, reply, relayId, json.returnUrl, json.fields || { JWT: json.jwt });
      }
      return request.success(json);
    };

    // A page (#13) is chosen from a <select>, which submits only its value — so
    // the title is composed here from the course/topic prefix plus the material's
    // own name. One read, on a path an instructor hits occasionally.
    var titleP = Promise.resolve(b.title);
    if (b.targetType === 'page' && !b.title) {
      titleP = Promise.resolve(Material.findById(b.targetId)).then(function(m) {
        var name = (m && m.name) || 'Page';
        return b.titlePrefix ? (b.titlePrefix + ' — ' + name) : name;
      }, function() { return b.titlePrefix || 'Page'; });
    }

    return titleP.then(function(resolvedTitle) {
    b.title = resolvedTitle;

    // LTI 1.1 returns a JSON-LD content-item graph in an OAuth-signed form POST,
    // where 1.3 returns a single signed JWT. Same selection either way.
    if (dl.version === '1.1') {
      var item11 = (b.targetType === 'assignment')
        ? lti11DeepLinking.assignmentContentItem({ courseId: b.courseId, materialId: b.targetId, title: b.title, scoreMaximum: 100 })
        : lti11DeepLinking.linkContentItem({
            courseId: b.courseId,
            lessonId: (b.targetType === 'topic' ? b.targetId : null),
            pageId:   (b.targetType === 'page'  ? b.targetId : null),
            title: b.title });
      return new Promise(function (resolve) {
        LtiConsumer.findByKey(dl.consumerKey, function (err, c) { resolve(err ? null : c); });
      }).then(function (consumer) {
        if (!consumer || consumer.disabled) {
          return request.fail({ message: 'Unknown consumer for this deep-linking session.' });
        }
        return done({
          returnUrl: dl.deep_link_return_url,
          fields: lti11DeepLinking.buildReturnForm({
            returnUrl   : dl.deep_link_return_url,
            consumerKey : consumer.key,
            secret      : consumer.secret,
            contentItems: [item11],
            data        : dl.data
          })
        });
      });
    }

    var item = (b.targetType === 'assignment')
      ? ltiDeepLinking.assignmentContentItem({ courseId: b.courseId, materialId: b.targetId, title: b.title, scoreMaximum: 1 })
      : ltiDeepLinking.linkContentItem({
          courseId: b.courseId,
          lessonId: (b.targetType === 'topic' ? b.targetId : null),
          pageId:   (b.targetType === 'page'  ? b.targetId : null),
          title: b.title });
    return new Promise(function(resolve) {
      LtiPlatform.findByIssuer(dl.platformIss, dl.platformCid, function(err, platform) {
        resolve(platform);
      });
    }).then(function(platform) {
      if (!platform) return request.fail({ message: 'Unknown platform for this deep-linking session.' });
      var token = ltiDeepLinking.buildDeepLinkingResponse({
        platform: platform, deploymentId: dl.deploymentId,
        settings: { deep_link_return_url: dl.deep_link_return_url, data: dl.data },
        contentItems: [item]
      });
      return done({ returnUrl: dl.deep_link_return_url, jwt: token });
    });
    });   // titleP
  },

  // GET /lti/deep-link — the instructor picks content to return to the LMS. Session + the
  // deep_linking_settings were established by the deep-linking launch (Task 3, in request.yar).
  // Not a hot path (an instructor sets up an assignment occasionally), so the per-course
  // Course->Lesson->Material traversal is acceptable; resolve in parallel.
  deepLinkPicker: function(request, reply) {
    // A deep-linking launch establishes the session and stashes ltiDeepLink. Arriving
    // here WITHOUT either usually means the browser refused the cookie the launch set:
    // the LMS iframe is a third-party context, and Chrome (in its phase-out cohort, or
    // with the setting on, or in Incognito), Safari by default, and Firefox in strict
    // mode all block cookies there. Confirmed live: an instructor's framed requests
    // arrived with NO cookies at all while his top-level requests in the same browser
    // were authenticated. See #217.
    //
    // Two things compose here:
    //  - The session is the happy path (a top-level launch, or a browser that still
    //    allows third-party cookies). The signed ?ctx= token the launch also put in
    //    the URL is the FALLBACK context: it says which deep-link request is being
    //    answered and carries no identity (lib/util/ltiDeepLinkCtx.js).
    //  - Redirecting a framed, cookieless request to /login is useless — signing in
    //    sets a cookie the browser refuses the same way, so it loops. With a valid ctx
    //    there IS a way forward: continue in a top-level tab, where the instructor's
    //    own first-party session applies. Without one (a 1.1-only deploy has no key to
    //    sign with, or the token is bad/expired) all we can do is explain the block.
    var framed = (request.headers['sec-fetch-dest'] === 'iframe'
               || request.headers['sec-fetch-dest'] === 'frame');
    var ctxToken = (request.query && request.query.ctx) || null;
    var relayId  = relayIdFrom(request.query && request.query.relay);
    // Bound to the launcher: with a session user present the binding must match;
    // without one (framed, cookieless) no check is possible and nothing proceeds.
    var chk      = ltiDeepLinkCtx.check(ctxToken, request.user && request.user.id);
    var ctxDl    = chk.dl;   // null when absent, bad, expired, or someone else's
    // A valid ctx wins: it names the request being answered. The session copy is
    // only what an earlier launch or picker render left in this browser, and with
    // two launches in flight (or a top-level tab reused across launches) it is stale.
    var dl = ctxDl || request.yar.get('ltiDeepLink');

    if (!request.user) {
      if (framed && ctxDl) {
        // A fresh relay id: the frame listens on it, the tab reports back on it.
        var newRelay = crypto.randomBytes(12).toString('base64url');
        return reply().view('lti/deep-link-continue.html', {
          continueUrl : '/lti/deep-link?ctx=' + encodeURIComponent(ctxToken) + '&relay=' + newRelay,
          relayId     : newRelay,
          siteName    : (config.app && config.app.siteName) || 'Trinket'
        });
      }
      if (framed) {
        return reply().view('lti/deep-link-cookies.html', {
          siteName : (config.app && config.app.siteName) || 'Trinket',
          siteHost : (request.info && request.info.hostname) || ''
        });
      }
      if (ctxDl) {
        // Top-level and signed out (the "Continue in a new tab" link, or a bookmarked
        // picker URL): an ordinary sign-in works here, so send them through it and
        // back to this same picker URL. Same `next` hand-off the login form honours.
        request.yar.set('next', '/lti/deep-link?ctx=' + encodeURIComponent(ctxToken)
          + (relayId ? '&relay=' + relayId : ''));
        return reply().redirect('/login');
      }
      // Top-level, signed out, nothing to continue on: someone opened the bare URL.
      return request.fail({ message: 'Deep linking session expired — relaunch from your LMS.' });
    }
    if (chk.mismatch) return mismatchPage(request, reply);

    if (!dl || !dl.deep_link_return_url) {
      return request.fail({ message: 'Deep linking session expired — relaunch from your LMS.' });
    }
    // Rendering from ctx: bring the session into agreement, so a later request in
    // this same tab that arrives without the token (a form that lost it, a reload
    // of the response page) answers the same launch, not an older one.
    if (ctxDl) request.yar.set('ltiDeepLink', ctxDl);
    // Context-aware picker. mode is set by the deep-linking launch:
    //  - 'assignment' (Canvas assignment_selection): offer assignments only.
    //  - 'content'    (Canvas link_selection): offer the whole course + its topics (lessons).
    //  - 'both'       (Moodle/D2L single entry): offer BOTH (course + topics AND assignments) as
    //                 tabs in the template; assignmentAllowed gates the assignment tab.
    // (Older sessions predate `mode`; fall back to the previous acceptMultiple behavior.)
    var mode = dl.mode || (dl.acceptMultiple ? 'content' : 'assignment');
    var bothMode = (mode === 'both');
    var contentMode = (mode === 'content');
    return new Promise(function(resolve, reject) {
      Course.findForUser(request.user.id, function(err, courses) {
        return err ? reject(err) : resolve(courses || []);
      });
    }).then(function(courses) {
      // Exclude archived/deleted courses (and therefore their topics/assignments) from the picker.
      courses = (courses || []).filter(function(c) { return c && !c.archived && !c.deleted; });
      return Promise.all(courses.map(function(course) {
        if (bothMode) {
          // Single-entry LMS: build BOTH datasets per course. Resolve each lesson once, then
          // derive topics (the lesson itself) and assignments (its assignment materials).
          return Promise.all((course.lessons || []).map(function(lessonId) {
            return Promise.resolve(Lesson.findById(lessonId)).then(function(lesson) {
              return lesson || null;
            }, function() { return null; });
          })).then(function(lessons) {
            lessons = lessons.filter(Boolean);
            // Draft topics are invisible to students, so linking one from the LMS
            // would send a class to content they cannot see (#13).
            var topics = lessons
              .filter(function(lesson) { return lesson && lesson.slug && !lesson.isDraft; })
              .map(function(lesson) { return { lessonId: lesson.id, title: lesson.name, slug: lesson.slug }; });
            // ONE material pass per lesson, deriving BOTH datasets. Pages were
            // previously discarded here (#13) — an instructor could only link a
            // whole topic, which lands on the topic's first page rather than the
            // one they meant. Reading the materials twice would double the
            // Firestore reads for no reason (CLAUDE.md cost rule).
            return Promise.all(lessons.filter(function(l) { return !l.isDraft; }).map(function(lesson) {
              return Promise.all((lesson.materials || []).map(function(materialId) {
                return Promise.resolve(Material.findById(materialId)).then(function(m) {
                  if (!m) return null;
                  if (m.isDraft) return null;   // draft page: students cannot see it
                  return { lessonId: lesson.id, materialId: m.id, title: m.name,
                           type: m.type, slug: m.slug };
                }, function() { return null; });
              }));
            })).then(function(perLesson) {
              var all = [].concat.apply([], perLesson).filter(Boolean);
              var assignments = all
                .filter(function(m) { return m.type === 'assignment'; })
                .map(function(m) { return { materialId: m.materialId, title: m.title }; });
              // A page needs a slug: the launch lands on #/{lessonSlug}/{materialSlug},
              // and a material without one cannot be addressed.
              var pagesByLesson = {};
              all.filter(function(m) { return m.type !== 'assignment' && m.slug; })
                 .forEach(function(m) {
                   (pagesByLesson[m.lessonId] = pagesByLesson[m.lessonId] || [])
                     .push({ materialId: m.materialId, title: m.title });
                 });
              topics.forEach(function(t) { t.pages = pagesByLesson[t.lessonId] || []; });
              return { id: course.id, name: course.name, slug: course.slug, topics: topics, assignments: assignments };
            });
          });
        }
        if (contentMode) {
          // topics = the course's lessons (id/title/slug); slug is required to land on the topic.
          // Each topic carries its pages (#13). This costs one material read per
          // material, which contentMode did not previously pay — the price of
          // being able to link a page at all. Assignments are excluded here:
          // link_selection mode is for non-graded placement.
          return Promise.all((course.lessons || []).map(function(lessonId) {
            return Promise.resolve(Lesson.findById(lessonId)).then(function(lesson) {
              if (!lesson || !lesson.slug || lesson.isDraft) return null;
              return Promise.all((lesson.materials || []).map(function(materialId) {
                return Promise.resolve(Material.findById(materialId)).then(function(m) {
                  return (m && m.slug && !m.isDraft && m.type !== 'assignment')
                    ? { materialId: m.id, title: m.name } : null;
                }, function() { return null; });
              })).then(function(pages) {
                return { lessonId: lesson.id, title: lesson.name, slug: lesson.slug,
                         pages: pages.filter(Boolean) };
              });
            }, function() { return null; });
          })).then(function(topics) {
            return { id: course.id, name: course.name, slug: course.slug, topics: topics.filter(Boolean) };
          });
        }
        return Promise.all((course.lessons || []).map(function(lessonId) {
          return Promise.resolve(Lesson.findById(lessonId)).then(function(lesson) {
            if (!lesson || lesson.isDraft) return [];   // draft topic: invisible to students
            return Promise.all((lesson.materials || []).map(function(materialId) {
              return Promise.resolve(Material.findById(materialId)).then(function(m) {
                return (m && m.type === 'assignment' && !m.isDraft)
                  ? { materialId: m.id, title: m.name } : null;
              });
            }));
          });
        })).then(function(perLesson) {
          var assignments = [].concat.apply([], perLesson).filter(Boolean);
          return { id: course.id, name: course.name, slug: course.slug, assignments: assignments };
        });
      }));
    }).then(function(view) {
      var anyAssignments = view.some(function (c) { return c.assignments && c.assignments.length > 0; });
      var anyTopics = view.some(function (c) { return c.topics && c.topics.length > 0; });
      return request.success({
        courses: view,
        // Threaded into the select forms so the flow survives a refused cookie (#217).
        // Only a token that verified — a stale one would just be dead weight.
        ctx: ctxDl ? ctxToken : null,
        // Pairs this tab with the frame that opened it, so select can hand the LMS
        // return back to the frame (#217).
        relay: relayId,
        mode: mode,
        contentMode: contentMode,
        bothMode: bothMode,
        assignmentAllowed: (dl.assignmentAllowed !== false),
        anyAssignments: anyAssignments,
        anyTopics: anyTopics,
        returnConfigured: true
      });
    }).catch(function (e) {
      return request.fail({ message: 'Could not load your courses. Please try again.' });
    });
  },

  // GET /lti/_preview-picker — DEV-ONLY preview of the deep-link picker with mock data, so the
  // picker UI can be iterated locally without an LMS deep-linking launch. 404s outside development.
  // Query: ?mode=both|content|assignment (default both).
  deepLinkPreview: function (request, reply) {
    if (process.env.NODE_ENV !== 'development') { return reply(Boom.notFound()); }
    var mode = (request.query && request.query.mode) || 'both';
    var courses = [{
      id: 'c1', name: 'CSCI-155 Example', slug: 'csci-155',
      topics: [{ lessonId: 'l1', title: 'Intro', slug: 'intro' }, { lessonId: 'l2', title: 'Loops', slug: 'loops' }],
      assignments: [{ materialId: 'm1', title: 'Lab 1: Hello World' }, { materialId: 'm2', title: 'Lab 2: Turtle Graphics' }]
    }];
    return request.success({
      courses: courses, mode: mode,
      contentMode: (mode === 'content'), bothMode: (mode === 'both'),
      assignmentAllowed: true, anyAssignments: true, anyTopics: true, returnConfigured: true
    });
  }

};
