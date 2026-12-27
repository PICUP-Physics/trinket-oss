#!/usr/bin/env node
//
// scripts/list-lti-email-links.js
//
// Lists LTI identities that are linked to an account they did not create and that
// the current linking rule (docs/lti/LTI-SPEC.md §8.2) would not link today, so a
// site admin can look each one over. Links the rule covers are only counted.
// Turn email linking on for the platforms and LTI 1.1 keys you trust first
// (/admin/lti-registrations); the links it covers then drop off this list. Platforms that
// share an issuer (every cloud Canvas does) cannot be told apart from an identity,
// so their links stay listed until all of them allow the link.
// The "linked" date is when the identity row was last written.
//
// READ-ONLY: it changes nothing. On Firestore it reads each LTI identity once,
// each account an identity points at once, and each platform and LTI 1.1 key once.
//
// Options:
//   --emails   also print each listed account's email address
//   --json     print the rows and totals as JSON instead of text
//
// Usage (local emulator):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 GOOGLE_CLOUD_PROJECT=demo-trinket \
//   NODE_ENV=development node scripts/list-lti-email-links.js
//
// Usage (prod, run from repo root, do NOT source .env first):
//   GOOGLE_CLOUD_PROJECT=<project> FIRESTORE_PROJECT_ID=<project> \
//   NODE_ENV=production NODE_APP_INSTANCE=cloudrun \
//   node scripts/list-lti-email-links.js
'use strict';

var projectId = process.env.FIRESTORE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || 'demo-trinket';
process.env.NODE_CONFIG = process.env.NODE_CONFIG ||
  JSON.stringify({ db: { backend: 'firestore', firestore: { projectId: projectId } } });

require('../config/db');   // connects MongoDB when that backend is configured; no-op on Firestore
var dbConfig = require('config').db;
var report = require('../lib/util/ltiEmailLinkReport');

// name the database on stderr, so it is seen even when stdout goes to a file
console.error('Database: ' + dbConfig.backend +
  (dbConfig.backend === 'firestore' ? ', project ' + ((dbConfig.firestore || {}).projectId || projectId) : ''));

var asJson = process.argv.indexOf('--json') >= 0;
var emails = process.argv.indexOf('--emails') >= 0;

report.load().then(function(data) {
  var result = report.classify(data, { emails: emails });
  var text = asJson ? JSON.stringify(result, null, 2) : report.format(result);
  // exit only once the output is flushed, so a long list survives being piped to a file
  process.stdout.write(text + '\n', function() { process.exit(0); });
}).catch(function(err) {
  console.error('Could not build the list:', err && err.message);
  process.exit(1);
});
