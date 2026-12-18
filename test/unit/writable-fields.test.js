// test/unit/writable-fields.test.js
const w = require('../../lib/util/writableFields');

describe('writableFields.pick', () => {
  it('keeps only listed keys that are present', () => {
    expect(w.pick({ a: 1, b: 2, c: undefined }, ['a', 'c', 'd'])).toEqual({ a: 1 });
  });
  it('returns an empty object for a missing payload', () => {
    expect(w.pick(undefined, ['a'])).toEqual({});
    expect(w.pick(null, ['a'])).toEqual({});
  });
  it('does not mutate the input', () => {
    const p = { a: 1, b: 2 }; w.pick(p, ['a']); expect(p).toEqual({ a: 1, b: 2 });
  });
  it('keeps falsy but defined values', () => {
    expect(w.pick({ a: 0, b: '', c: null, d: false }, ['a', 'b', 'c', 'd'])).toEqual({ a: 0, b: '', c: null, d: false });
  });
  it('copies only own listed keys and returns a plain object', () => {
    const out = w.pick(JSON.parse('{"__proto__":{"x":1},"a":1}'), ['a']);
    expect(out).toEqual({ a: 1 });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out.x).toBeUndefined();
  });
  it('exports the exact allow-lists', () => {
    expect(w.USER_SIGNUP).toEqual(['email', 'password', 'fullname', 'username']);
    expect(w.USER_PROFILE).toEqual(['name', 'avatar', 'username']);
    expect(w.TRINKET_CREATE).toEqual(['code', 'lang', 'name', 'displayOnly', 'assets', 'settings', '_origin_id']);
    expect(w.TRINKET_FORK).toEqual(['code', 'name', 'description', 'assets', 'settings', '_origin_id']);
    expect(w.TRINKET_UPDATE).toEqual(['code', 'assets', 'settings', 'name', 'description', 'published']);
    expect(Object.isFrozen(w.USER_PROFILE)).toBe(true);
  });
});
