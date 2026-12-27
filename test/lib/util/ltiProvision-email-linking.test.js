'use strict';

// When a launch carries the email of an existing account, that account is linked
// only for the connection owner or a platform that has linking enabled.
// Everyone else gets their own account.
const ltiProvision    = require('../../../lib/util/ltiProvision');
const User            = require('../../../lib/models/user');
const LtiUserIdentity = require('../../../lib/models/ltiUserIdentity');

const crypto          = require('crypto');

const ISS = 'https://lms.example';
const PLACEHOLDER = /^lti-[0-9a-f]{16}@lti\.local$/;
const uniq = () => Math.random().toString(36).slice(2, 10);

async function existingUser({ admin } = {}) {
  const id = uniq();
  const user = new User({
    email: 'owner-' + id + '@example.com',
    username: 'owner-' + id,
    fullname: 'Existing Person',
    source: 'firebase'
  });
  await user.save();
  if (admin) await user.grant('admin', 'site');
  return user;
}

function claimsFor(email) {
  return { iss: ISS, sub: 'sub-' + uniq(), email: email, name: 'Launch Person' };
}

const launch = (claims, platform) => ltiProvision.provisionUser(claims, platform, {});

const placeholderFor = (claims) => 'lti-' + crypto.createHash('sha1')
  .update(claims.iss + '|' + claims.sub).digest('hex').slice(0, 16) + '@lti.local';

// An account left behind with the launch's placeholder email and no identity row.
async function placeholderAccount(claims, source) {
  const user = new User({
    email: placeholderFor(claims),
    username: 'left-' + uniq(),
    fullname: 'Launch Person',
    source: source
  });
  await user.save();
  return user;
}

async function expectReused(claims, user, seeded) {
  expect(String(user.id)).toBe(String(seeded.id));
  const holders = await User.model.find({ email: placeholderFor(claims) });
  expect(holders.length).toBe(1);
  const identity = await LtiUserIdentity.findByIssSub(claims.iss, claims.sub);
  expect(identity.userId).toBe(String(seeded.id));
}

async function expectSeparateAccount(claims, user, existing) {
  expect(String(user.id)).not.toBe(String(existing.id));
  expect(user.email).toMatch(PLACEHOLDER);
  expect(user.source).toBe('lti');
  const identity = await LtiUserIdentity.findByIssSub(claims.iss, claims.sub);
  expect(identity.userId).toBe(String(user.id));
  const unchanged = await User.findById(existing.id);
  expect(unchanged.email).toBe(existing.email);
}

describe('ltiProvision links by email only when allowed', () => {
  it('creates a separate account when the platform does not have linking enabled', async () => {
    const existing = await existingUser();
    const claims = claimsFor(existing.email);
    const user = await launch(claims, { issuer: ISS });
    await expectSeparateAccount(claims, user, existing);
  });

  it('returns the same account when that identity launches again', async () => {
    const existing = await existingUser();
    const claims = claimsFor(existing.email);
    const first = await launch(claims, { issuer: ISS });
    const second = await launch(claims, { issuer: ISS });
    expect(String(second.id)).toBe(String(first.id));
  });

  it('links a non-admin account when the platform has linking enabled', async () => {
    const existing = await existingUser();
    const user = await launch(claimsFor(existing.email), { linkAccountsByEmail: true });
    expect(String(user.id)).toBe(String(existing.id));
  });

  it('does not link a site admin on the strength of platform linking', async () => {
    const existing = await existingUser({ admin: true });
    const claims = claimsFor(existing.email);
    const user = await launch(claims, { linkAccountsByEmail: true });
    await expectSeparateAccount(claims, user, existing);
  });

  it('links the account of whoever initiated the platform registration', async () => {
    const existing = await existingUser();
    const user = await launch(claimsFor(existing.email), {
      initiatedByEmail: existing.email.replace('owner-', 'Owner-').replace('example.com', 'Example.com')
    });
    expect(String(user.id)).toBe(String(existing.id));
  });

  it('links the registration initiator even when they are a site admin', async () => {
    const existing = await existingUser({ admin: true });
    const user = await launch(claimsFor(existing.email), {
      initiatedByEmail: existing.email.toUpperCase()
    });
    expect(String(user.id)).toBe(String(existing.id));
  });

  it('links the owner of a 1.1 consumer key', async () => {
    const existing = await existingUser();
    const user = await launch(claimsFor(existing.email), { ownerUserId: existing.id });
    expect(String(user.id)).toBe(String(existing.id));
  });

  it('does not link through a 1.1 key owned by someone else, or by no one', async () => {
    const other = await existingUser();
    for (const platform of [{ ownerUserId: other.id }, {}]) {
      const existing = await existingUser();
      const claims = claimsFor(existing.email);
      const user = await launch(claims, platform);
      await expectSeparateAccount(claims, user, existing);
    }
  });

  it('ignores a trustEmail property', async () => {
    const existing = await existingUser();
    const claims = claimsFor(existing.email);
    const user = await launch(claims, { trustEmail: true });
    await expectSeparateAccount(claims, user, existing);
  });

  it('keeps an identity that is already linked', async () => {
    const existing = await existingUser();
    const claims = claimsFor(existing.email);
    await new LtiUserIdentity({ iss: claims.iss, sub: claims.sub, userId: existing.id }).save();
    const user = await launch(claims, { issuer: ISS });
    expect(String(user.id)).toBe(String(existing.id));
  });

  it('creates a placeholder account when the launch carries no email', async () => {
    const claims = claimsFor(undefined);
    const user = await launch(claims, { linkAccountsByEmail: true });
    expect(user.email).toMatch(PLACEHOLDER);
    expect(user.source).toBe('lti');
  });

  it('reuses the placeholder account when the launch email may not be linked', async () => {
    const existing = await existingUser();
    const claims = claimsFor(existing.email);
    const seeded = await placeholderAccount(claims, 'lti');
    const user = await launch(claims, { issuer: ISS });
    await expectReused(claims, user, seeded);
  });

  it('reuses the placeholder account when the launch carries no email', async () => {
    const claims = claimsFor(undefined);
    const seeded = await placeholderAccount(claims, 'lti');
    const user = await launch(claims, { issuer: ISS });
    await expectReused(claims, user, seeded);
  });

  it('does not take over a placeholder-email account that LTI did not create', async () => {
    // Dropping the test database removes the indexes; restore them where the backend has any.
    if (User.model.syncIndexes) await User.model.syncIndexes();
    const claims = claimsFor(undefined);
    const seeded = await placeholderAccount(claims, 'firebase');
    const attempt = launch(claims, { issuer: ISS });
    if (User.model.syncIndexes) {
      // the unique email index refuses the second account
      await expect(attempt).rejects.toThrow(/E11000 duplicate key/);
      expect(await LtiUserIdentity.findByIssSub(claims.iss, claims.sub)).toBeFalsy();
    } else {
      expect(String((await attempt).id)).not.toBe(String(seeded.id));
    }
  });
});

// An LTI 1.1 key with "Link existing accounts by email" on links student accounts only.
describe('an LTI 1.1 key with email linking on', () => {
  const KEY = { lti11: true, linkAccountsByEmail: true };

  async function withCourseRole(role) {
    const user = await existingUser();
    await user.grant(role, 'course', { id: uniq() });
    return User.findById(user.id);
  }

  it('links an account with no course roles', async () => {
    const existing = await existingUser();
    const user = await launch(claimsFor(existing.email), KEY);
    expect(String(user.id)).toBe(String(existing.id));
  });

  it('links an account that is a student in a course', async () => {
    const existing = await withCourseRole('course-student');
    const user = await launch(claimsFor(existing.email), KEY);
    expect(String(user.id)).toBe(String(existing.id));
  });

  it('does not link when the setting is off', async () => {
    const existing = await existingUser();
    const claims = claimsFor(existing.email);
    await expectSeparateAccount(claims, await launch(claims, { lti11: true }), existing);
  });

  it('does not link a site admin', async () => {
    const existing = await existingUser({ admin: true });
    const claims = claimsFor(existing.email);
    await expectSeparateAccount(claims, await launch(claims, KEY), existing);
  });

  it('does not link an account marked as an instructor', async () => {
    const existing = await existingUser();
    existing.isInstructor = true;
    await existing.save();
    const claims = claimsFor(existing.email);
    await expectSeparateAccount(claims, await launch(claims, KEY), existing);
  });

  for (const role of ['course-owner', 'course-admin', 'course-collaborator', 'course-associate']) {
    it('does not link an account with the ' + role + ' role on any course', async () => {
      const existing = await withCourseRole(role);
      await existing.grant('course-student', 'course', { id: uniq() });
      const claims = claimsFor(existing.email);
      await expectSeparateAccount(claims, await launch(claims, KEY), existing);
    });
  }

  it('does not link when the launch is from a known instructor whose account is not marked yet', async () => {
    const existing = await existingUser();
    const claims = claimsFor(existing.email);
    const user = await ltiProvision.provisionUser(claims, KEY, { isInstructor: true });
    await expectSeparateAccount(claims, user, existing);
  });

  it('still links the key\'s owner, whatever their roles', async () => {
    const existing = await withCourseRole('course-owner');
    const user = await launch(claimsFor(existing.email), Object.assign({ ownerUserId: existing.id }, KEY));
    expect(String(user.id)).toBe(String(existing.id));
  });
});

it('a 1.3 platform with email linking on still links an instructor', async () => {
  const existing = await existingUser();
  await existing.grant('course-owner', 'course', { id: uniq() });
  const user = await ltiProvision.provisionUser(claimsFor(existing.email), { linkAccountsByEmail: true }, { isInstructor: true });
  expect(String(user.id)).toBe(String(existing.id));
});
