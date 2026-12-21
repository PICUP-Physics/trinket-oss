'use strict';

// LTI Dynamic Registration: the tool's POST to the platform's registration_endpoint.
// Instructure-hosted Canvas takes longer than 5 s to answer that POST (production logs,
// 2026-12-21: six registrations from a Canvas sandbox each failed at ~5.2 s with
// "Registration failed: This operation was aborted"). The openid-configuration GET is
// fast (~0.3 s) and keeps its short limit; the registration POST needs a longer one.

const dns = require('dns');
const ltiRegistration = require('../../../lib/util/ltiRegistration');

const OPENID_CONFIG = { registration_endpoint: 'https://lms.example.edu/api/lti/registrations' };

// A fetch that answers after `delayMs`, or never if delayMs is Infinity, and honours abort
// the way Node's fetch does.
function slowFetch(delayMs) {
  return vi.fn(function (url, opts) {
    return new Promise(function (resolve, reject) {
      var t = delayMs === Infinity ? null : setTimeout(function () {
        resolve(new Response(JSON.stringify({ client_id: 'abc123' }), { status: 200 }));
      }, delayMs);
      opts.signal.addEventListener('abort', function () {
        clearTimeout(t);
        reject(new DOMException('This operation was aborted', 'AbortError'));
      });
    });
  });
}

describe('ltiRegistration.register timeout', () => {
  let realFetch;
  beforeEach(() => {
    realFetch = globalThis.fetch;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(dns, 'lookup').mockImplementation(function (host, opts, cb) {
      cb(null, [{ address: '93.184.216.34', family: 4 }]);
    });
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('succeeds when the platform takes 8 s to answer the registration POST', async () => {
    globalThis.fetch = slowFetch(8000);
    const p = ltiRegistration.register(OPENID_CONFIG, 'platform-token');
    const settled = p.then((v) => ({ ok: v }), (e) => ({ err: e.message }));
    await vi.advanceTimersByTimeAsync(8000);
    expect(await settled).toEqual({ ok: { client_id: 'abc123' } });
  });

  it('gives up on a platform that never answers, with a message that says so', async () => {
    globalThis.fetch = slowFetch(Infinity);
    const p = ltiRegistration.register(OPENID_CONFIG, 'platform-token');
    const settled = p.then((v) => ({ ok: v }), (e) => ({ err: e.message }));
    await vi.advanceTimersByTimeAsync(60000);
    const r = await settled;
    expect(r.err).toMatch(/did not respond within \d+ seconds/);
  });
});
