'use strict';

// When a launch carries the email of an existing account, that account is linked
// only for the connection owner or a platform that has linking enabled.
// Everyone else gets their own account.
const ltiProvision    = require('../../../lib/util/ltiProvision');
const User            = require('../../../lib/models/user');
const LtiUserIdentity = require('../../../lib/models/ltiUserIdentity');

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
});
