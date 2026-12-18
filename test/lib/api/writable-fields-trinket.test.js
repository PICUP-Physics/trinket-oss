const flow     = require('../../helpers/flow.cjs');
const defaults = require('../../helpers/defaults');
const mongoose = require('mongoose');
const User     = require('../../../lib/models/user');
const Trinket  = require('../../../lib/models/trinket');
beforeEach(() => { flow.cookies = {}; flow.activeUser = 'user'; });
const oid = () => new mongoose.Types.ObjectId();
const byLogin = (login) => new Promise((res, rej) => User.findByLogin(login, (e, d) => e ? rej(e) : res(d)));
function extraFields(extra) {
  return Object.assign({ courseId: oid(), materialId: oid(), _creator: oid(), _owner: oid(),
    comments: [{ commentText: 'note', commentType: 'feedback', displayName: 'Someone' }],
    submissionState: 'submitted', submittedOn: new Date().toISOString(), startedOn: new Date().toISOString(),
    shortCode: 'extra0000001' }, extra || {});
}
function expectClean(doc) {
  expect(doc.courseId).toBeUndefined(); expect(doc.materialId).toBeUndefined();
  expect(doc.comments.length).toBe(0); expect(doc.submissionState).toBeUndefined();
  expect(doc.submittedOn).toBeUndefined(); expect(doc.startedOn).toBeUndefined();
  expect(doc.shortCode).not.toBe('extra0000001');
}

describe('trinket create writes only the listed fields', () => {
  it('ignores course, submission, ownership and shortCode fields', async () => {
    await flow.switchUser('user'); const me = await byLogin(defaults.login.email);
    await flow.post('/api/trinkets', defaults.extend(extraFields(), 'trinket'));
    expect(flow.lastResponse.statusCode).toBe(200);
    const doc = await Trinket.findById(flow.lastResponse.body.data.id);
    expectClean(doc);
    expect(String(doc._creator)).toBe(String(me._id)); expect(String(doc._owner)).toBe(String(me._id));
  });
  it('still applies the settings sanitiser to the picked settings', async () => {
    await flow.switchUser('user');
    await flow.post('/api/trinkets', defaults.extend({ settings: { runtime: 'bogus', plainEditor: true } }, 'trinket'));
    const doc = await Trinket.findById(flow.lastResponse.body.data.id);
    expect(doc.settings.runtime).toBe(''); expect(doc.settings.plainEditor).toBe(true);
  });
});

describe('anonymous fork writes only the listed fields', () => {
  it('ignores course, submission and ownership fields and keeps parent lang', async () => {
    await flow.switchUser('user');
    await flow.post('/api/trinkets', defaults.extend({ name: 'Parent' }, 'trinket'));
    const parent = flow.lastResponse.body.data;
    flow.cookies = {}; await flow.switchUser('');
    await flow.post('/api/trinkets/' + parent.id + '/forks', extraFields({ code: 'print(1)', _remix: true }));
    expect(flow.lastResponse.statusCode).toBe(200);
    const doc = await Trinket.findById(flow.lastResponse.body.data.id);
    expectClean(doc);
    expect(doc._creator).toBeUndefined(); expect(doc._owner).toBeUndefined();
    expect(String(doc._parent)).toBe(String(parent.id)); expect(doc.lang).toBe(parent.lang);
    expect(doc.name).toBe('Parent Remix');
  });
});

describe('trinket update writes only the listed fields', () => {
  it('changes code but ignores ownership, course and comment fields', async () => {
    await flow.switchUser('user'); const me = await byLogin(defaults.login.email);
    await flow.post('/api/trinkets', defaults.trinket);
    const id = flow.lastResponse.body.data.id;
    await flow.put('/api/trinkets/' + id + '/code', extraFields({ code: 'print(2)' }));
    expect(flow.lastResponse.statusCode).toBe(200);
    const doc = await Trinket.findById(id);
    expect(doc.code).toBe('print(2)'); expectClean(doc);
    expect(String(doc._creator)).toBe(String(me._id)); expect(String(doc._owner)).toBe(String(me._id));
  });
  it('still publishes through the published route', async () => {
    await flow.switchUser('user');
    await flow.post('/api/trinkets', defaults.trinket);
    const id = flow.lastResponse.body.data.id;
    await flow.put('/api/trinkets/' + id + '/published', { published: true });
    expect(flow.lastResponse.statusCode).toBe(200);
    expect((await Trinket.findById(id)).published).toBe(true);
  });
  it('round-trips published: false through the published route', async () => {
    await flow.switchUser('user');
    await flow.post('/api/trinkets', defaults.trinket);
    const id = flow.lastResponse.body.data.id;
    await flow.put('/api/trinkets/' + id + '/published', { published: true });
    await flow.put('/api/trinkets/' + id + '/published', { published: false });
    expect(flow.lastResponse.statusCode).toBe(200);
    expect((await Trinket.findById(id)).published).toBe(false);
  });
});
