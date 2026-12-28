(function(root) {
  'use strict';

  // Works around a Safari 27.2 bug (https://bugs.webkit.org/show_bug.cgi?id=329421).
  // When a strict-mode function directly returns a call to a WebAssembly function
  // that takes one floating-point number, Safari can pass it the wrong number.
  // Pyodide turns every JavaScript number into a Python one through such a line,
  // so programs got wrong values from the browser, usually with no error.
  //
  // Storing the result before returning it avoids the bug. This changes that one
  // line in Pyodide's own file and runs the corrected copy; loadPyodide() then
  // uses it, because it skips its download when _createPyodideModule exists.
  //
  // Used by the page and by the worker, so no window or document here.
  // Remove it once Safari 27.2 is no longer in use.

  // Any variable name matches, since each Pyodide build is minified.
  var LINE = /return Number\.isSafeInteger\((\w+)\)\?_PyLong_FromDouble\(\1\):_PyFloat_FromDouble\(\1\);/g;
  var CORRECTED = '{let made;if(Number.isSafeInteger($1))made=_PyLong_FromDouble($1);' +
    'else made=_PyFloat_FromDouble($1);return made}';

  // Every WebKit browser, not one Safari version: iPhone browsers report their
  // own version numbers, and the corrected line is right everywhere.
  function isWebKit(userAgent) {
    return /AppleWebKit\//.test(userAgent || '') && !/Chrome\/|Chromium\//.test(userAgent);
  }

  // The corrected source, or null if the line is not there exactly once.
  function correctNumberCalls(source) {
    var found = source.match(LINE);
    return found && found.length === 1 ? source.replace(LINE, CORRECTED) : null;
  }

  // Not a blob: script, which the embed pages' Content-Security-Policy blocks.
  // Called this way, eval runs the text in the global scope, as a script would.
  function evaluateGlobally(text) { (0, eval)(text); }

  // Resolves to true if the corrected copy is in place. Never rejects: after any
  // problem, Pyodide loads the usual way.
  function preloadCorrectedPyodide(indexURL, options) {
    var opts = options || {};
    var userAgent = 'userAgent' in opts ? opts.userAgent : root.navigator && root.navigator.userAgent;
    if (!isWebKit(userAgent)) return Promise.resolve(false);

    var fetcher  = opts.fetcher  || function(url) { return root.fetch(url); };
    var evaluate = opts.evaluate || evaluateGlobally;
    var warn     = opts.warn     || function(message) { console.warn(message); };
    var url      = indexURL + 'pyodide.asm.js';

    return Promise.resolve().then(function() { return fetcher(url); }).then(function(response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.text();
    }).then(function(source) {
      var corrected = correctNumberCalls(source);
      if (corrected === null) throw new Error('the line to correct was not found');
      evaluate(corrected + '\n//# sourceURL=' + url);
      return true;
    }).catch(function(err) {
      warn('Safari number correction not applied: ' + (err && err.message || err));
      return false;
    });
  }

  var api = {
    isWebKit: isWebKit,
    correctNumberCalls: correctNumberCalls,
    preloadCorrectedPyodide: preloadCorrectedPyodide
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TrinketPyodideNumbers = api;
})(globalThis);
