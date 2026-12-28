'use strict';
// Safari 27.2 can hand a WebAssembly function the wrong number when a
// strict-mode JavaScript function directly returns that call (WebKit 329421).
// Pyodide turns every JavaScript number into a Python one through such a line.
const fs   = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');
const numbers = require('../../public/js/embed/pyodide-numbers.js');
const { createWorkerClient } = require('../../public/js/embed/worker-client.js');

const LINE = 'if(e==="number")return Number.isSafeInteger(t)?_PyLong_FromDouble(t):_PyFloat_FromDouble(t);';
const UA = {
  safari:  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15',
  iosChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1',
  chrome:  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  firefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0'
};
const INDEX = 'https://cdn.example/pyodide/v0.28.1/full/';

function setup(source, extra) {
  const seen = { fetched: [], ran: [], warned: [] };
  return { seen, opts: Object.assign({
    userAgent: UA.safari,
    fetcher: (url) => { seen.fetched.push(url); return Promise.resolve({ ok: true, text: () => Promise.resolve(source) }); },
    evaluate: (text) => { seen.ran.push(text); },
    warn: (m) => { seen.warned.push(m); }
  }, extra || {}) };
}

describe('Pyodide numbers in Safari', () => {
  it('applies to Safari and iPhone browsers, not to Chrome or Firefox', () => {
    expect(numbers.isWebKit(UA.safari)).toBe(true);
    expect(numbers.isWebKit(UA.iosChrome)).toBe(true);
    expect(numbers.isWebKit(UA.chrome)).toBe(false);
    expect(numbers.isWebKit(UA.firefox)).toBe(false);
    expect(numbers.isWebKit(undefined)).toBe(false);
  });

  it('stores the result before returning it, and still picks int or float', () => {
    const fixed = numbers.correctNumberCalls('before;' + LINE + 'after;');
    expect(fixed).toMatch(/^before;.*after;$/);
    expect(fixed).not.toContain(LINE);
    const convert = new Function('e', 't', '_PyLong_FromDouble', '_PyFloat_FromDouble',
      numbers.correctNumberCalls(LINE) + 'return "other"');
    const run = (e, t) => convert(e, t, (x) => ['int', x], (x) => ['float', x]);
    expect(run('number', 7)).toEqual(['int', 7]);
    expect(run('number', -1.5)).toEqual(['float', -1.5]);
    expect(run('string', 'x')).toBe('other');
  });

  it('still matches if a Pyodide build renames the variable', () => {
    const fixed = numbers.correctNumberCalls(LINE.replace(/\bt\b/g, 'n2'));
    expect(fixed).toContain('made=_PyLong_FromDouble(n2)');
    expect(fixed).toContain('made=_PyFloat_FromDouble(n2)');
  });

  it('changes nothing unless the line is there exactly once', () => {
    expect(numbers.correctNumberCalls('something else')).toBe(null);
    expect(numbers.correctNumberCalls(LINE + LINE)).toBe(null);
  });

  it('runs a corrected copy from the same Pyodide address', async () => {
    const { seen, opts } = setup('a;' + LINE);
    expect(await numbers.preloadCorrectedPyodide(INDEX, opts)).toBe(true);
    expect(seen.fetched).toEqual([INDEX + 'pyodide.asm.js']);
    expect(seen.ran).toHaveLength(1);
    expect(seen.ran[0]).toContain(numbers.correctNumberCalls('a;' + LINE));
  });

  it('leaves other browsers alone', async () => {
    const { seen, opts } = setup(LINE, { userAgent: UA.chrome });
    expect(await numbers.preloadCorrectedPyodide(INDEX, opts)).toBe(false);
    expect(seen.fetched).toEqual([]);
  });

  it('warns and falls back when the copy cannot be fetched, corrected or run', async () => {
    const cases = [
      setup('no such line'),
      setup(LINE, { fetcher: () => Promise.reject(new Error('offline')) }),
      setup(LINE, { fetcher: () => Promise.resolve({ ok: false, status: 503 }) }),
      setup(LINE, { evaluate: () => { throw new Error('blocked'); } })
    ];
    for (const { seen, opts } of cases) {
      expect(await numbers.preloadCorrectedPyodide(INDEX, opts)).toBe(false);
      expect(seen.warned).toHaveLength(1);
    }
  });
});

describe('both Python runtimes use it', () => {
  it('both page bundles include it before pyodide.js', () => {
    const bundles = read('lib/views/embed/pyodide.html').split('extra_js.concat([').slice(1).map((b) => b.split('])')[0]);
    expect(bundles).toHaveLength(2);
    bundles.forEach((b) => {
      expect(b).toContain("'/js/embed/pyodide-numbers.js'");
      expect(b.indexOf('pyodide-numbers.js')).toBeLessThan(b.indexOf("'/js/embed/pyodide.js'"));
    });
  });

  it('the page corrects numbers before loading Pyodide', () => {
    const body = read('public/js/embed/pyodide.js').split('function ensurePyodide()')[1].split('\n}\n')[0];
    expect(body).toMatch(/preloadCorrectedPyodide\(PYODIDE_INDEX_URL\)[\s\S]*loadPyodide\(\{ indexURL/);
  });

  it('the page tells the worker where the helper is', () => {
    expect(read('public/js/embed/pyodide.js')).toMatch(/numbersUrl\s*:\s*assetUrl\('\/js\/embed\/pyodide-numbers\.js'\)/);
    const posted = [];
    createWorkerClient({ workerUrl: 'w', pyodideUrl: 'p', numbersUrl: '/n.js',
      WorkerCtor: function() { this.postMessage = (m) => posted.push(m); } });
    expect(posted[0].numbersUrl).toBe('/n.js');
  });

  it('the worker corrects numbers before loading Pyodide, and starts without the helper if it must', () => {
    const boot = read('public/js/embed/pyodide-worker.js').split('var boot = function(msg)')[1].split('setStdout')[0];
    expect(boot).toMatch(/import\(msg\.numbersUrl\)[\s\S]*preloadCorrectedPyodide\(msg\.indexURL\)[\s\S]*\.catch\([\s\S]*import\(msg\.pyodideUrl\)/);
  });
});
