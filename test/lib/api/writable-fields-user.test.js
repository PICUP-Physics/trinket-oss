const flow     = require('../../helpers/flow.cjs');
const defaults = require('../../helpers/defaults');
const User     = require('../../../lib/models/user');
const FB_MODE  = process.env.TEST_AUTH_PROVIDER === 'firebase';
beforeEach(() => { flow.cookies = {}; flow.activeUser = 'user'; });
const byLogin = (login) => new Promise((res, rej) => User.findByLogin(login, (e, d) => e ? rej(e) : res(d)));
const EXTRA = { roles: [{ context: 'site', roles: ['admin'], permissions: [] }], isInstructor: true,
                approved: true, verified: true, email: 'other@example.com', password: 'another-secret' };

describe('profile update writes only name, avatar, username', () => {
  it('ignores every other field in the payload', async () => {
    await flow.switchUser('user');
    const before = await byLogin(defaults.login.email);
    await flow.updateProfile(before.id, Object.assign({ username: before.username, name: 'Renamed' }, EXTRA));
    expect(flow.lastResponse.statusCode).toBe(200);
    const after = await User.findById(before.id);
    expect(after.name).toBe('Renamed');
    expect(after.email).toBe(before.email);
    expect(after.password).toBe(before.password);
    expect(after.isInstructor).toBe(before.isInstructor);
    expect(after.approved).toBe(before.approved);
    expect(after.verified).toBe(before.verified);
    expect(after.hasRole('admin')).toBe(false);
  });
});

describe.skipIf(FB_MODE)('signup writes only email, password, fullname, username', () => {
  it('creates an ordinary user whatever else the form carries', async () => {
    flow.cookies = {}; await flow.switchUser('');
    await flow.register(Object.assign({ email: 'smuggle@example.com' }, EXTRA, { email: 'smuggle@example.com' }));
    expect(flow.lastResponse.statusCode).toBe(302);
    const u = await byLogin('smuggle@example.com');
    expect(u).toBeTruthy();
    expect(u.hasRole('admin')).toBe(false);
    expect(u.hasRole('user')).toBe(true);
    expect(u.isInstructor).toBe(false);
    expect(u.verified).toBe(false);
  });
});
