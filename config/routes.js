var Joi               = require('joi'),
    yaml              = require('js-yaml'),
    fs                = require('fs'),
    helpers           = require('../lib/util/helpers'),
    config            = require('config'),
    constants         = require('./constants'),  // Ensure constants is loaded
    reservedUsernames = yaml.safeLoad(fs.readFileSync(__dirname + '/reserved.yaml', 'utf8')),
    routes;

// Make recaptcha optional when not configured
var recaptchaValidation = (config.app.recaptcha && config.app.recaptcha.secretkey)
  ? Joi.string().required()
  : Joi.string().allow('').optional();

routes = [
  {
    route  : 'GET / pages.index',
    html   : 'index.html',
    enable : true
  },
  {
    route  : 'GET /welcome pages.welcome',
    config : { auth: 'session' }
  },
  {
    route  : 'GET /home pages.home',
    html   : 'home.html',
    config : { auth: 'session' }
  },
  {
    route : 'GET /account-deleted users.deleted'
  },
  {
    // Which build is this deploy serving? Public (identity only); site admins
    // also get infrastructure detail. No auth config needed — the default
    // strategy is session/mode:'try', so request.user is set when logged in.
    route : 'GET /version version.show'
  },
  {
    route : 'PUT /api/users/{userId} users.updateProfile',
    config : {
      auth: 'session',
      validate : {
        payload : {
          name     : Joi.string().min(1).max(140),
          avatar   : Joi.string().allow('').optional(),
          username : Joi.string().min(3).max(20).regex(/^[a-z][a-z0-9\-\_]*$/i).required().invalid(...reservedUsernames)
        },
        language : {
          username : {
            "regular expression" : "Usernames must begin with a letter and must only contain alphanumeric characters and hyphens (-)."
          }
        }
      }
    }
  },
  {
    route  : 'GET /courses/new courses.creationForm',
    html   : 'courses/create.html',
    config : {
      auth: 'session',
      pre : [helpers.coursesEnabled, 'canCreateCourse(user)']
    }
  },
  {
    route : 'POST /courses courses.create',
    html  : {
      redirect : '/{user.username}/courses/{course.slug}'
    },
    fail  : {
      redirect : '/courses/new'
    },
    config : {
      auth: 'session',
      pre : [helpers.coursesEnabled, 'canCreateCourse(user)'],
      validate: {
        payload : {
          name: Joi.string().min(1).max(140).required(),
          description: Joi.string().max(500),
          courseType: Joi.string().valid('public', 'private', 'open').optional(),
          contentDefault: Joi.string().valid('publish', 'draft').optional()
        }
      }
    }
  },
  {
    route: 'POST /{userSlug}/courses/{courseSlug}/copy courses.copy',
    success: {
      redirect: '{classPageUrl}'
    },
    fail : {
      redirect : '/welcome'
    },
    config : {
      auth: 'session',
      pre:  [helpers.coursesEnabled, 'canCreateCourse(user)', 'user(params.userSlug)', {method:helpers.courseBySlug, assign:'course'}]
    }
  },
  {
    route  : 'GET /{userSlug}/courses/{courseSlug}/download.zip courses.download',
    config : {
      auth: 'session',
      pre  : [helpers.coursesEnabled, 'user(params.userSlug)', {method:helpers.courseBySlug, assign:'course'}],
      validate : {
        query : {
          format : Joi.string().valid('md', 'html').required()
        }
      }
    }
  },
  {
    route  : 'GET /{userSlug}/courses/{courseSlug} courses.coursePage',
    html   : 'courses/view.html',
    config : {
      pre  : [helpers.coursesEnabled, 'user(params.userSlug)', {method:helpers.courseBySlug, assign:'course'}]
    }
  },
  {
    route : 'GET /api/classes/{userSlug}/{courseSlug} classes.getClass',
    config: {
      pre : [helpers.coursesEnabled, 'user(params.userSlug)', {method:helpers.courseBySlug, assign:'course'}]
    }
  },
  {
    route : 'GET /courses/accept/{token} classes.acceptInvitation',
    html  : 'classes/view.html',
    config : {
      pre : [helpers.coursesEnabled]
    }
  },
  {
    route : 'GET /courses/join/{accessCode} classes.joinFromLink',
    html : 'classes/view.html',
    config : {
      pre : [helpers.coursesEnabled]
    }
  },
  {
    route  : 'GET /api/files/{fileId}/{fileName} files.download',
    config : {
      pre : ['file(params.fileId)']
    }
  },
  {
    route  : 'GET /admin admin.index',
    html   : 'admin/index.html',
    fail   : {
      html : 'login.html'
    },
    config : {
      auth: 'session',
      pre  : [
        'isAdmin(user)'
      ]
    }
  },
  {
    route : 'GET /admin/{adminPage*} admin.index',
    html  : 'admin/index.html',
    fail  : {
      html : 'login.html'
    },
    config : {
      auth: 'session',
      pre  : [
        'isAdmin(user)'
      ]
    }
  },
  {
    route : 'POST /admin/upload admin.uploadUsers',
    html : 'admin/index.html',
    config : {
      auth: 'session',
      pre : ['isAdmin(user)']
    }
  },
  {
    route : 'POST /admin/lti-registrations/activate admin.activateLtiRegistration',
    config : {
      auth : 'session',
      pre  : ['isAdmin(user)']
    }
  },
  {
    route : 'POST /admin/lti-registrations/email-linking admin.setLtiEmailLinking',
    config : {
      auth : 'session',
      pre  : ['isAdmin(user)']
    }
  },
  {
    route : 'POST /admin/lti-registrations/lti11-email-linking admin.setLti11EmailLinking',
    config : {
      auth : 'session',
      pre  : ['isAdmin(user)']
    }
  },
  {
    route : 'GET /account users.account',
    html  : 'users/account.html',
    config : {
      auth: 'session'
    }
  },
  {
    route : 'GET /account/{accountPage} users.account',
    html  : 'users/account.html',
    config : {
      auth: 'session'
    }
  },
  {
    route  : 'POST /file files.upload',
    config : {
      auth: 'session',
      payload : {
        maxBytes  : 1048576 * 10, // 10MB
        output : 'file',
        multipart : true // Hapi v19+ rejects multipart/form-data with 415 unless opted in
      },
      validate : {
        payload : {
          type   : Joi.string().valid('embed', 'download').optional(),
          upload : Joi.any().required()
        }
      }
    }
  },
  {
    route : 'POST /file/avatar files.uploadAvatar',
    config : {
      auth: 'session',
      payload : {
        maxBytes  : 1048576 * 5, // 5MB
        output: 'file',
        multipart : true // Hapi v19+ rejects multipart/form-data with 415 unless opted in
      },
      validate : {
        payload : {
          upload : Joi.any().required()
        }
      }
    },
    reply : {
      host : true,
      path : true
    }
  },
  {
    route  : 'GET /u/{username}/classes classes.viewCourses',
    html   : 'classes/courses.html',
    config : {
      pre : [helpers.coursesEnabled, { method : helpers.userByUsername, assign : 'user' }]
    }
  },
  {
    route  : 'GET /u/{username}/classes/{courseSlug} classes.viewClass',
    html   : 'classes/view.html',
    config : {
      pre : [helpers.coursesEnabled, { method : helpers.userByUsername, assign : 'user' }, { method : helpers.courseBySlug, assign : 'course' }]
    }
  },
  {
    // published-trinket "site" — the vanity URL produced by the Publish modal
    route  : 'GET /u/{username}/sites/{trinketSlug} trinket.getByShortCode',
    html   : 'trinket/{trinket.lang}/{trinket.lang}.html',
    config : {
      pre : [
        { method : helpers.userByUsername, assign : 'user' },
        { method : helpers.trinketByOwnerAndSlug, assign : 'trinket' },
        helpers.requirePublished,
        { method : helpers.findFeaturedTrinkets, assign : 'featuredTrinkets' }
      ]
    }
  },
  {
    route : 'GET /embed/beta/{type} trinket.beta',
    html  : 'embed/beta/{type}.html',
    config : {
      pre : [{ method: helpers.findFeaturedTrinkets, assign: 'featuredTrinkets' }]
    }
  },
  {
    route : 'GET /embed/{lang}/{trinketId} trinket.embed',
    html  : 'embed/{lang}.html',
    config : {
      pre : [helpers.trinketTypeEnabled, helpers.validLang, helpers.findTrinket]
    }
  },
  {
    route : 'GET /assignment-embed/{lang}/{trinketId} trinket.assignment', // regular "student" view, auto save
    html : 'embed/{lang}.html',
    config : {
      auth: 'session',
      pre : [helpers.trinketTypeEnabled, helpers.validLang, helpers.findTrinket]
    }
  },
  {
    route : 'GET /assignment-embed-feedback/{lang}/{trinketId} trinket.assignmentFeedback', // "teacher" feedback view, draft
    html : 'embed/{lang}.html',
    config : {
      auth: 'session',
      pre : [helpers.trinketTypeEnabled, helpers.validLang, helpers.findTrinket]
    }
  },
  {
    route : 'GET /assignment-embed-viewonly/{lang}/{trinketId} trinket.viewOnly', // view-only, no auto save or draft
    html : 'embed/{lang}.html',
    config : {
      pre : [helpers.trinketTypeEnabled, helpers.validLang, helpers.findTrinket]
    }
  },
  {
    route : 'GET /embed/blocks-iframe trinket.index',
    html  : 'embed/blocks-iframe.html'
  },
  {
    route : 'GET /embed/glowscript-blocks-iframe trinket.index',
    html  : 'embed/glowscript-blocks-iframe.html'
  },
  {
    route : 'GET /embed/{lang} trinket.embed',
    html: 'embed/{lang}.html',
    config : {
      pre : [helpers.trinketTypeEnabled, helpers.validLang, { method: helpers.getDefaultTrinket, assign: 'trinket' }]
    }
  },
  {
    route : 'GET /tools/{version}/jekyll/embed/{lang} trinket.embed',
    html: 'embed/{lang}.html',
    config : {
      pre : [helpers.trinketTypeEnabled, helpers.validLang]
    }
  },
  {
    route : 'GET /skulpt trinket.index',
    success: {
      redirect: '/python'
    }
  },
  {
    route : 'GET /skulpt/{hash} trinket.index',
    success : {
      redirect: '/python/{hash}'
    }
  },
  {
    route : 'POST /python trinket.create',
    config : {
      validate : {
        payload : {
          code : Joi.string().required(),
        }
      }
    }
  },
  {
    route : 'GET /vpython trinket.index',
    success : {
      redirect : '/glowscript'
    }
  },
  {
    route : 'GET /vpython/{shortCode} trinket.index',
    success : {
      redirect : '/glowscript/{shortCode}'
    }
  },
  {
    route : 'GET /webvpython trinket.index',
    success : {
      redirect : '/glowscript'
    }
  },
  {
    route : 'GET /webvpython/{shortCode} trinket.index',
    success : {
      redirect : '/glowscript/{shortCode}'
    }
  },
  {
    route : 'GET /r trinket.index',
    success : {
      redirect : '/R'
    }
  },
  {
    route : 'GET /r/{shortCode} trinket.index',
    success : {
      redirect : '/R/{shortCode}'
    }
  },
  {
    route : 'GET /legacy/embed/{lang}/{shortCode} trinket.legacyEmbedRedirect'
  },
  {
    route : 'GET /legacy/embed/{shortCode} trinket.legacyEmbedRedirect'
  },
  {
    route : 'GET /legacy/{lang}/{shortCode} trinket.legacyRedirect'
  },
  {
    route : 'GET /legacy/{shortCode} trinket.legacyRedirect'
  },
  {
    route : 'GET /library/trinkets/{path*} trinket.library',
    config : {
      pre : [helpers.trinketTypeEnabled],
      validate : {
        query : {
          lang : Joi.string().optional(),
          user : Joi.string().optional(),
          go   : Joi.string().optional(),
          _3d  : Joi.string().optional()
        }
      }
    },
    html  : 'trinket/library.html'
  },
  {
    route : 'GET /library/folder/{slug} folders.listView',
    config : {
      auth: 'session'
    },
    html : 'trinket/library.html'
  },
  {
    route  : 'GET /library/courses courses.library',
    config : {
      auth : 'session',
      pre  : [helpers.coursesEnabled]
    },
    html   : 'courses/library.html'
  },
  {
    route : 'GET /docs/colors pages.index',
    html  : 'docs/colors.html'
  },
  // ── LTI 1.3 — Connect your LMS (instructor-gated) ───────────────────────────
  // Approved instructors mint a Dynamic Registration link to hand to their LMS admin.
  {
    route : 'GET /lti/connect connectLms.page',
    html  : 'lti/connect-lms.html',
    config : { auth : 'session', pre : [ 'canInitiateLtiRegistration(user)' ] }
  },
  {
    route : 'POST /lti/connect/token connectLms.createToken',
    config : { auth : 'session', pre : [ 'canInitiateLtiRegistration(user)' ] }
  },
  {
    route : 'POST /lti/connect/lti11-key connectLms.createLti11Key',
    config : { auth : 'session', pre : [ 'canInitiateLtiRegistration(user)' ] }
  },
  // ── LTI 1.3 (Tool) ──────────────────────────────────────────────────────────
  // Public (no session); the launch establishes the session. See docs/lti/LTI-SPEC.md.
  {
    route : 'GET /lti11/config.xml lti.configXml11',
    config : {
      auth : false
    }
  },
  {
    route : 'POST /lti11/launch lti.launch11',
    config : {
      auth : false
    }
  },
  // Canvas stores the review URL as a basic_lti_launch submission and RELAUNCHES the
  // tool here when a grader opens SpeedGrader. It is a normal signed 1.1 launch, so it
  // shares the 1.1 handler; the submission id rides in the path (see util/ltiReview).
  {
    route : 'POST /lti/review/{submissionId} lti.launch11',
    config : {
      auth : false
    }
  },
  {
    // Where an LTI review launch lands: the feedback panel, chrome-free, sized for
    // an LMS grader pane. Session established by the launch itself.
    route : 'GET /lti/review-panel/{trinketId} lti.reviewPanel',
    html  : 'lti/review-panel.html',
    config: { auth: 'session' }
  },
  {
    route : 'GET /lti/jwks lti.jwks',
    config : {
      auth : false
    }
  },
  {
    route : 'GET /lti/login lti.loginInit',
    config : {
      auth : false
    }
  },
  {
    route : 'POST /lti/login lti.loginInit',
    config : {
      auth : false
    }
  },
  {
    route : 'POST /lti/launch lti.launch',
    config : {
      auth : false
    }
  },
  // A first launch that would create an account asks first: connect one, or continue.
  // See util/ltiConnect.
  {
    route : 'POST /lti/account/start lti.accountStart',
    config : { auth : false }
  },
  {
    // 'try': a signed-out visitor is sent to sign in and back.
    route : 'GET /lti/account/connect lti.accountConnectPage',
    config : { auth : { strategy : 'session', mode : 'try' } }
  },
  {
    route : 'POST /lti/account/connect lti.accountConnect',
    config : { auth : 'session' }
  },
  {
    route : 'POST /lti/account/continue lti.accountContinue',
    config : { auth : false }
  },
  {
    route : 'GET /lti/deep-link lti.deepLinkPicker',
    html  : 'lti/deep-link-picker.html',
    // 'try', not required. A deep-linking launch arrives in the LMS's iframe; when the
    // browser blocks third-party cookies nothing of the session reaches us, and a hard
    // 401 sends the instructor to a login page that CANNOT work there — signing in
    // sets a cookie the browser will refuse too. Letting the handler run means it can
    // decide: continue on the signed ?ctx= token when the launch carried one, explain
    // the cookie block when it did not, and render the picker when there is a session.
    // See #217.
    config: { auth: { strategy: 'session', mode: 'try' } }
  },
  {
    route : 'POST /lti/deep-link/select lti.deepLinkSelect',
    html  : 'lti/deep-link-response.html',
    config: { auth: 'session' }
  },
  {
    // DEV-ONLY: preview the deep-link picker with mock data (no LMS launch). Handler 404s
    // outside NODE_ENV=development. ?mode=both|content|assignment. For fast local UI iteration.
    route : 'GET /lti/_preview-picker lti.deepLinkPreview',
    html  : 'lti/deep-link-picker.html',
    config: { auth: false }
  },
  {
    route : 'GET /lti/register lti.registerInit',
    html  : 'lti/register-confirm.html',
    fail  : {
      html : 'lti/register-error.html'
    },
    config : {
      auth : false
    }
  },
  {
    route : 'POST /lti/register lti.registerComplete',
    html  : 'lti/register-close.html',
    fail  : {
      html : 'lti/register-error.html'
    },
    config : {
      auth : false
    }
  },
];

// trinket language specific routes
config.constants.trinketLangs.forEach(function(lang) {
  // language landing page
  routes.push({
      route  : 'GET /' + lang + ' trinket.index'
    , html   : 'trinket/' + lang + '/' + lang + '.html'
    , config : {
        pre  : [
            helpers.trinketTypeEnabled
          , {
                method : helpers.findFeaturedTrinkets
              , assign : 'featuredTrinkets'
            }
        ]
    }
  });

  // trailing slash landing page
  routes.push({
      route   : 'GET /' + lang + '/ pages.index'
    , success : {
        redirect : '/' + lang
      }
    , config  : {
        pre : [helpers.trinketTypeEnabled, helpers.validLang]
      }
  });

  // specific trinket landing page
  routes.push({
      route  : 'GET /' + lang + '/{shortCode} trinket.getByShortCode'
    , html   : 'trinket/' + lang + '/' + lang + '.html'
    , config : {
        pre  : [
            helpers.trinketTypeEnabled
          , helpers.findTrinket
          , {
                method : helpers.findFeaturedTrinkets
              , assign : 'featuredTrinkets'
            }
        ]
      }
  });

  // download the "main" file for a trinket
  routes.push({
      route : 'GET /' + lang + '/{shortCode}/ trinket.downloadMain'
    , config : {
        pre : [helpers.trinketTypeEnabled]
      }
  });

  // download specific file for a trinket
  routes.push({
      route : 'GET /' + lang + '/{shortCode}/{path*} trinket.downloadFile'
    , config : {
        pre : [helpers.trinketTypeEnabled]
      }
  });
});

// Auth provider routes — a deploy uses exactly ONE provider
// (config.auth.provider: 'local' | 'firebase'); everything provider-specific
// (login/signup pages, session establishment, password flows, OAuth redirects)
// lives behind config/auth_routes.js. The rest of the app only sees the
// session ('request.user').
routes = routes.concat(require('./auth_routes'));

module.exports = routes;
