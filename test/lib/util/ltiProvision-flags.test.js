'use strict';

// A launch sets the instructor flag only on accounts that LTI created. It may
// raise approved on any account, and never lowers it.
const ltiProvision = require('../../../lib/util/ltiProvision');
const User         = require('../../../lib/models/user');

const ISS = 'https://lms.example';
const LINKING = { linkAccountsByEmail: true };
const uniq = () => Math.random().toString(36).slice(2, 10);

async function existingUser(fields) {
  const id = uniq();
  const user = new User(Object.assign({
    email: 'flags-' + id + '@example.com',
    username: 'flags-' + id,
    fullname: 'Existing Person',
    source: 'firebase'
  }, fields));
  await user.save();
  return user;
}

function claimsFor(email) {
  return { iss: ISS, sub: 'sub-' + uniq(), email: email, name: 'Launch Person' };
}

// provisions, then reads the account back as stored
async function launch(claims, isInstructor) {
  const user = await ltiProvision.provisionUser(claims, LINKING, { isInstructor: isInstructor });
  return User.findById(user.id);
}

describe('ltiProvision account flags', () => {
  it('leaves an existing instructor account an instructor after a learner launch', async () => {
    const existing = await existingUser({ isInstructor: true, approved: true });
    const stored = await launch(claimsFor(existing.email), false);
    expect(String(stored.id)).toBe(String(existing.id));
    expect(stored.isInstructor).toBe(true);
  });

  it('does not make an existing account an instructor on an instructor launch', async () => {
    const existing = await existingUser({ isInstructor: false });
    const stored = await launch(claimsFor(existing.email), true);
    expect(String(stored.id)).toBe(String(existing.id));
    expect(stored.isInstructor).toBe(false);
  });

  it('approves an existing account that was not approved', async () => {
    const existing = await existingUser({ approved: false });
    const stored = await launch(claimsFor(existing.email), false);
    expect(String(stored.id)).toBe(String(existing.id));
    expect(stored.approved).toBe(true);
  });

  it('follows the launch value on an account that LTI created', async () => {
    const claims = claimsFor('created-' + uniq() + '@example.com');
    const first = await launch(claims, false);
    expect(first.source).toBe('lti');
    expect(first.isInstructor).toBe(false);

    const second = await launch(claims, true);
    expect(String(second.id)).toBe(String(first.id));
    expect(second.isInstructor).toBe(true);

    const third = await launch(claims, false);
    expect(third.isInstructor).toBe(false);
  });
});
