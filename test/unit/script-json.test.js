const scriptJson = require('../../lib/util/scriptJson');

describe('scriptJson', () => {
  it('escapes the characters that can end or alter a script block', () => {
    const out = scriptJson({ t: '</script><script>x</script> & <b>', u: 'a\u2028b\u2029c' });
    expect(out).not.toMatch(/[<>&\u2028\u2029]/);
    expect(out).toContain('\\u003c/script\\u003e');
    expect(out).toContain('\\u0026');
    expect(out).toContain('\\u2028');
    expect(out).toContain('\\u2029');
  });
  it('round-trips through JSON.parse unchanged', () => {
    const v = { s: '</script>&<>', n: 1, a: [true, null, 'x\u2028'], o: { k: 'v' } };
    expect(JSON.parse(scriptJson(v))).toEqual(v);
  });
  it('renders undefined as null', () => {
    expect(scriptJson(undefined)).toBe('null');
    expect(scriptJson(null)).toBe('null');
  });
  it('is registered as a nunjucks filter with the same output', () => {
    // lib/util/nunjucks.js exports { render, compile, ... } but not its Environment,
    // so capture the filter registration made while the module loads.
    const nunjucks = require('nunjucks');
    const filters = {};
    const orig = nunjucks.Environment.prototype.addFilter;
    nunjucks.Environment.prototype.addFilter = function (name, fn) {
      filters[name] = fn;
      return orig.apply(this, arguments);
    };
    try {
      require('../../lib/util/nunjucks');
    } finally {
      nunjucks.Environment.prototype.addFilter = orig;
    }
    const f = filters.scriptJson;
    expect(typeof f).toBe('function');
    expect(f({ a: '<' })).toBe(scriptJson({ a: '<' }));
  });
});
