// An LTI 1.1 key works without any admin, so the page that creates it has to say
// when to ask one for email linking.
const { JSDOM } = require('jsdom');
const flow      = require('../../helpers/flow.cjs');

const NOTICE = 'If any of your students already have trinket accounts, ask a site admin to turn on ' +
  "email linking for this key before they first launch. Otherwise they'll get a second account.";

it('the Connect your LMS page tells instructors to ask for email linking before creating a 1.1 key', async () => {
  flow.cookies    = {};
  flow.activeUser = 'user';
  await flow.switchUser('admin');
  await flow.get('/lti/connect');

  const form = new JSDOM(flow.lastResponse.text).window.document.getElementById('gen11-form');
  expect(form).not.toBeNull();
  expect(form.previousElementSibling.textContent.replace(/\s+/g, ' ').trim()).toBe(NOTICE);
  // the section heading must not contradict the notice
  expect(form.parentElement.textContent).toContain('no LMS admin needed');
});
