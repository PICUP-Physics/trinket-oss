'use strict';

// The report lists LTI identities that sit on an account they did not create and
// that the current linking rule (lib/util/ltiEmailLink.js) would not link.
const report          = require('../../../lib/util/ltiEmailLinkReport');
const ltiProvision    = require('../../../lib/util/ltiProvision');
const User            = require('../../../lib/models/user');
const LtiUserIdentity = require('../../../lib/models/ltiUserIdentity');
const LtiPlatform     = require('../../../lib/models/ltiPlatform');
const LtiConsumer     = require('../../../lib/models/ltiConsumer');

const uniq = () => Math.random().toString(36).slice(2, 10);

async function account({ admin, source } = {}) {
  const id = uniq();
  const user = new User({
    email: 'person-' + id + '@example.com',
    username: 'person-' + id,
    fullname: 'Existing Person',
    source: source || 'firebase'
  });
  await user.save();
  if (admin) await user.grant('admin', 'site');
  return user;
}

async function platform(fields) {
  const p = new LtiPlatform(Object.assign({
    issuer: 'https://lms-' + uniq() + '.example',
    clientId: 'client-' + uniq(),
    authLoginUrl: 'https://lms.example/auth',
    jwksUrl: 'https://lms.example/jwks',
    status: 'active'
  }, fields));
  await p.save();
  return p;
}

async function key(fields) {
  const c = new LtiConsumer(Object.assign({ key: 'k-' + uniq(), secret: 's-' + uniq(), name: 'report test' }, fields));
  await c.save();
  return c;
}

// An identity row pointing at an account that already existed.
async function linked(iss, user) {
  const row = new LtiUserIdentity({ iss: iss, sub: 'sub-' + uniq(), userId: String(user.id), email: user.email });
  await row.save();
  return row;
}

// The database is shared with other test files, so look only at this test's connection.
async function rowsFor(iss, opts) {
  const result = report.classify(await report.load(), opts);
  return result.rows.filter((r) => r.iss === iss);
}

describe('ltiEmailLinkReport', () => {
  it('lists a link to an existing account on a platform with linking off', async () => {
    const p = await platform();
    const user = await account();
    const row = await linked(p.issuer, user);

    const rows = await rowsFor(p.issuer);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      iss: p.issuer,
      sub: row.sub,
      userId: String(user.id),
      username: user.username,
      admin: false,
      accountSource: 'firebase',
      reason: 'linking is off for this platform'
    });
    expect(rows[0].linkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('leaves out email addresses unless asked for them', async () => {
    const p = await platform();
    const user = await account();
    await linked(p.issuer, user);

    expect((await rowsFor(p.issuer))[0]).not.toHaveProperty('email');
    expect((await rowsFor(p.issuer, { emails: true }))[0].email).toBe(user.email);
  });

  it('does not list a link on a platform with linking on', async () => {
    const p = await platform({ linkAccountsByEmail: true });
    await linked(p.issuer, await account());
    expect(await rowsFor(p.issuer)).toEqual([]);
  });

  it('lists a link to a site admin even when the platform has linking on', async () => {
    const p = await platform({ linkAccountsByEmail: true });
    const admin = await account({ admin: true });
    await linked(p.issuer, admin);

    const rows = await rowsFor(p.issuer);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ userId: String(admin.id), admin: true, reason: 'site admin account' });
  });

  it('does not list a link to whoever registered the platform', async () => {
    const admin = await account({ admin: true });
    const p = await platform({ initiatedByEmail: admin.email.toUpperCase() });
    await linked(p.issuer, admin);
    expect(await rowsFor(p.issuer)).toEqual([]);
  });

  it('checks an LTI 1.1 key against its owner', async () => {
    const owner = await account();
    const other = await account();
    const owned = await key({ ownerUserId: String(owner.id) });
    const unowned = await key();

    await linked('lti11:' + owned.key, owner);
    await linked('lti11:' + owned.key, other);
    await linked('lti11:' + unowned.key, other);

    const ownedRows = await rowsFor('lti11:' + owned.key);
    expect(ownedRows.length).toBe(1);
    expect(ownedRows[0]).toMatchObject({ userId: String(other.id), reason: 'linking is off for this key' });

    const unownedRows = await rowsFor('lti11:' + unowned.key);
    expect(unownedRows.length).toBe(1);
    expect(unownedRows[0].reason).toBe('linking is off for this key');
  });

  it('follows the linking setting of an LTI 1.1 key, for student accounts only', async () => {
    const on = await key({ linkAccountsByEmail: true });
    const student = await account();
    const teacher = await account();
    await teacher.grant('course-owner', 'course', { id: uniq() });
    const admin = await account({ admin: true });
    for (const user of [student, teacher, admin]) await linked('lti11:' + on.key, user);

    const reasons = {};
    (await rowsFor('lti11:' + on.key)).forEach((r) => { reasons[r.userId] = r.reason; });
    expect(reasons).toEqual({
      [String(teacher.id)]: 'not a student account',
      [String(admin.id)]: 'site admin account'
    });
  });

  it('lists a link whose connection record is gone', async () => {
    const iss = 'https://gone-' + uniq() + '.example';
    await linked(iss, await account());
    const rows = await rowsFor(iss);
    expect(rows.length).toBe(1);
    expect(rows[0].reason).toBe('no active connection record');
  });

  it('does not list an identity that created its own account', async () => {
    const p = await platform();
    const fresh = { iss: p.issuer, sub: 'sub-' + uniq(), email: 'new-' + uniq() + '@example.com', name: 'New Person' };
    const taken = { iss: p.issuer, sub: 'sub-' + uniq(), email: (await account()).email, name: 'Other Person' };
    const noEmail = { iss: p.issuer, sub: 'sub-' + uniq(), name: 'No Email' };
    await ltiProvision.provisionUser(fresh, p, {});
    await ltiProvision.provisionUser(taken, p, {});
    await ltiProvision.provisionUser(noEmail, p, {});

    expect(await rowsFor(p.issuer)).toEqual([]);
  });

  it('lists a later identity that was attached to an account LTI created', async () => {
    const first = await platform();
    const second = await platform();
    const claims = { iss: first.issuer, sub: 'sub-' + uniq(), email: 'new-' + uniq() + '@example.com', name: 'New Person' };
    const created = await ltiProvision.provisionUser(claims, first, {});
    await new Promise((r) => setTimeout(r, 20));
    await linked(second.issuer, created);

    expect(await rowsFor(first.issuer)).toEqual([]);
    const rows = await rowsFor(second.issuer);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ userId: String(created.id), accountSource: 'lti' });
  });

  it('lists a link when only some of the platforms sharing its issuer allow it', async () => {
    const off = await platform();
    await platform({ issuer: off.issuer, linkAccountsByEmail: true });
    await linked(off.issuer, await account());

    const rows = await rowsFor(off.issuer);
    expect(rows.length).toBe(1);
    expect(rows[0].reason).toBe('allowed by only 1 of the 2 platforms sharing this issuer');
  });

  it('does not list a link when every platform sharing its issuer allows it', async () => {
    const one = await platform({ linkAccountsByEmail: true });
    await platform({ issuer: one.issuer, linkAccountsByEmail: true });
    await linked(one.issuer, await account());
    expect(await rowsFor(one.issuer)).toEqual([]);
  });

  it('ignores a platform that is not active', async () => {
    const active = await platform();
    await platform({ issuer: active.issuer, linkAccountsByEmail: true, status: 'pending' });
    await linked(active.issuer, await account());
    expect((await rowsFor(active.issuer))[0].reason).toBe('linking is off for this platform');

    const pendingOnly = await platform({ linkAccountsByEmail: true, status: 'pending' });
    await linked(pendingOnly.issuer, await account());
    expect((await rowsFor(pendingOnly.issuer))[0].reason).toBe('no active connection record');
  });

  it('orders the identities on an account by when each was last written, not by the created field', () => {
    const lti = { id: 'lti1', username: 'lti1', email: 'real@example.com', source: 'lti', hasRole: () => false };
    const started = new Date(Date.UTC(2026, 0, 1));
    const data = {
      identities: [
        // attached later, but its created field is older (or the same) than the creator's
        { iss: 'https://late.example', sub: 's2', userId: 'lti1', created: started, lastUpdated: new Date(Date.UTC(2026, 2, 1)) },
        { iss: 'https://first.example', sub: 's1', userId: 'lti1', created: new Date(Date.UTC(2026, 1, 1)), lastUpdated: new Date(Date.UTC(2026, 1, 1)) }
      ],
      users: [lti],
      platforms: [
        { issuer: 'https://first.example', clientId: 'c1', status: 'active' },
        { issuer: 'https://late.example', clientId: 'c2', status: 'active' }
      ],
      consumers: []
    };
    const result = report.classify(data);
    expect(result.rows.map((r) => r.iss)).toEqual(['https://late.example']);
    expect(result.rows[0].linkedOn).toBe('2026-03-01');
    expect(result.summary.createdOwnAccount).toBe(1);

    data.identities[1].created = started;   // same created value on both
    expect(report.classify(data).rows.map((r) => r.iss)).toEqual(['https://late.example']);
  });

  it('counts identities whose account no longer exists without listing them', async () => {
    const p = await platform();
    const gone = await account();
    await linked(p.issuer, gone);
    await User.model.deleteOne({ _id: gone.id });

    const result = report.classify(await report.load());
    expect(result.rows.filter((r) => r.iss === p.issuer)).toEqual([]);
    expect(result.summary.accountMissing).toBeGreaterThanOrEqual(1);
  });

  it('puts a site admin first within a connection and adds up the summary', () => {
    const person = (id, admin, source) => ({
      id: id, username: id, email: id + '@example.com', source: source, hasRole: () => admin
    });
    const at = (n) => new Date(Date.UTC(2026, 0, n));
    const data = {
      identities: [
        { iss: 'https://a.example', sub: 's1', userId: 'u1', lastUpdated: at(1) },
        { iss: 'https://a.example', sub: 's2', userId: 'admin1', lastUpdated: at(2) },
        { iss: 'https://a.example', sub: 's3', userId: 'lti1', lastUpdated: at(3) },
        { iss: 'https://b.example', sub: 's4', userId: 'u2', lastUpdated: at(4) },
        { iss: 'https://a.example', sub: 's5', userId: 'nobody', lastUpdated: at(5) }
      ],
      users: [person('u1', false, 'firebase'), person('admin1', true, 'firebase'),
              person('lti1', false, 'lti'), person('u2', false, 'firebase')],
      platforms: [
        { issuer: 'https://a.example', clientId: 'c1', name: 'A', linkAccountsByEmail: false },
        { issuer: 'https://b.example', clientId: 'c2', name: 'B', linkAccountsByEmail: true }
      ],
      consumers: []
    };

    const result = report.classify(data);
    expect(result.rows.map((r) => r.userId)).toEqual(['admin1', 'u1']);
    expect(result.rows[0].connection).toBe('A');
    expect(result.summary).toEqual({
      identities: 5, accounts: 4, platforms: 2, keys: 0, documentsRead: 11,
      createdOwnAccount: 1, coveredByRule: 1, listed: 2, accountMissing: 1
    });
  });

  it('lists connections that reach a site admin first, each connection once', () => {
    const person = (id, admin) => ({ id: id, username: id, email: id + '@example.com', source: 'firebase', hasRole: () => admin });
    const result = report.classify({
      identities: [
        { iss: 'https://a.example', sub: 's1', userId: 'zed', lastUpdated: new Date(1) },
        { iss: 'https://b.example', sub: 's2', userId: 'bob', lastUpdated: new Date(2) },
        { iss: 'https://b.example', sub: 's3', userId: 'root', lastUpdated: new Date(3) },
        { iss: 'https://a.example', sub: 's4', userId: 'amy', lastUpdated: new Date(4) }
      ],
      users: [person('zed', false), person('bob', false), person('root', true), person('amy', false)],
      platforms: [
        { issuer: 'https://a.example', clientId: 'c1', name: 'A' },
        { issuer: 'https://b.example', clientId: 'c2', name: 'B' }
      ],
      consumers: []
    });
    expect(result.rows.map((r) => r.userId)).toEqual(['root', 'bob', 'amy', 'zed']);

    const text = report.format(result);
    expect(text.split('https://a.example (A)').length).toBe(2);
    expect(text.split('https://b.example (B)').length).toBe(2);
    expect(text.indexOf('https://b.example (B)')).toBeLessThan(text.indexOf('https://a.example (A)'));
  });

  it('prints one line per listed link and the totals', () => {
    const text = report.format({
      rows: [{
        iss: 'https://a.example', connection: 'A', sub: 's2', userId: 'admin1', username: 'ada',
        admin: true, accountSource: 'firebase', linkedOn: '2026-01-02', reason: 'site admin account'
      }],
      summary: {
        identities: 5, accounts: 4, platforms: 2, keys: 0, documentsRead: 11,
        createdOwnAccount: 1, coveredByRule: 3, listed: 1, accountMissing: 0
      }
    });
    expect(text).toContain('https://a.example (A)');
    expect(text).toContain('site admin account');
    expect(text).toContain('admin1');
    expect(text).toContain('ada');
    expect(text).toContain('2026-01-02');
    expect(text).toContain('5 identities');
    expect(text).toContain('0 keys');
    expect(text).toContain('(11 documents read)');
    expect(text).not.toContain('@');
  });

  it('says so when the database holds no identities at all', () => {
    const text = report.format({
      rows: [],
      summary: {
        identities: 0, accounts: 0, platforms: 0, keys: 0, documentsRead: 0,
        createdOwnAccount: 0, coveredByRule: 0, listed: 0, accountMissing: 0
      }
    });
    expect(text).toContain('No LTI identities found');
    expect(text).not.toContain('Nothing to list');
  });

  it('says so when nothing is listed', () => {
    const text = report.format({
      rows: [],
      summary: {
        identities: 2, accounts: 2, platforms: 1, keys: 0, documentsRead: 5,
        createdOwnAccount: 2, coveredByRule: 0, listed: 0, accountMissing: 0
      }
    });
    expect(text).toContain('Nothing to list');
    expect(text).not.toContain('No LTI identities');
    expect(text).toContain('1 platform,');
  });
});
