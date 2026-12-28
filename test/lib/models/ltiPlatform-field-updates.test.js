'use strict';

// Changing the email-linking switch and recording a deployment each write only their own
// field, so a request holding an older copy of the platform cannot undo the other.
const LtiPlatform     = require('../../../lib/models/ltiPlatform');
const ltiRegistration = require('../../../lib/util/ltiRegistration');

const ISS = 'https://canvas.test';
const CID = 'client-abc';

async function seed(overrides) {
  const p = new LtiPlatform(Object.assign({
    issuer: ISS, clientId: CID,
    authLoginUrl: ISS + '/api/lti/authorize_redirect',
    jwksUrl: ISS + '/api/lti/security/jwks',
    status: 'active'
  }, overrides || {}));
  await p.save();
  return p;
}

const load = () => new Promise((resolve, reject) =>
  LtiPlatform.findByIssuer(ISS, CID, (err, p) => err ? reject(err) : resolve(p)));

const addDeployment = (platform, id) => new Promise((resolve, reject) =>
  platform.addDeployment(id, (err, p) => err ? reject(err) : resolve(p)));

const ids = (platform) => Array.from(platform.deploymentIds);

describe('LMS platform field updates', () => {
  it('recording a deployment from an older copy keeps the linking switch off', async () => {
    await seed({ linkAccountsByEmail: true });
    const older = await load();
    await load();

    const updated = await ltiRegistration.setEmailLinking(ISS, CID, false);
    expect(updated.linkAccountsByEmail).toBe(false);
    await addDeployment(older, 'new-dep');

    const stored = await load();
    expect(stored.linkAccountsByEmail).toBe(false);
    expect(ids(stored)).toContain('new-dep');
    expect(ids(older)).toContain('new-dep');
  });

  it('changing the switch keeps deployments recorded in the meantime', async () => {
    await seed({ deploymentIds: ['first'] });
    const current = await load();
    const older = await load();
    await addDeployment(current, 'added');

    // setEmailLinking reads the platform itself; hand it the older copy.
    const spy = vi.spyOn(LtiPlatform, 'findByIssuer')
      .mockImplementation((issuer, clientId, cb) => cb(null, older));
    try {
      await ltiRegistration.setEmailLinking(ISS, CID, true);
    } finally {
      spy.mockRestore();
    }

    const stored = await load();
    expect(stored.linkAccountsByEmail).toBe(true);
    expect(ids(stored)).toEqual(['first', 'added']);
  });

  it('writes nothing for a deployment that is already known', async () => {
    await seed({ deploymentIds: ['known'] });
    const platform = await load();
    const update = vi.spyOn(LtiPlatform, 'findByIdAndUpdate');
    const save   = vi.spyOn(platform, 'save');
    try {
      const result = await addDeployment(platform, 'known');
      expect(result).toBe(platform);
      expect(update).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    } finally {
      update.mockRestore();
    }
    expect(ids(await load())).toEqual(['known']);
  });

  it('recording a deployment writes no other field', async () => {
    await seed({ name: 'Stored name' });
    const platform = await load();
    platform.name = 'Unsaved name';
    platform.linkAccountsByEmail = true;
    await addDeployment(platform, 'new-dep');

    const stored = await load();
    expect(stored.name).toBe('Stored name');
    expect(stored.linkAccountsByEmail).toBe(false);
    expect(ids(stored)).toEqual(['new-dep']);
  });

  it('changing the switch writes no other field', async () => {
    await seed({ name: 'Stored name' });
    const platform = await load();
    platform.name = 'Unsaved name';
    const spy = vi.spyOn(LtiPlatform, 'findByIssuer')
      .mockImplementation((issuer, clientId, cb) => cb(null, platform));
    try {
      await ltiRegistration.setEmailLinking(ISS, CID, true);
    } finally {
      spy.mockRestore();
    }

    const stored = await load();
    expect(stored.name).toBe('Stored name');
    expect(stored.linkAccountsByEmail).toBe(true);
  });
});
