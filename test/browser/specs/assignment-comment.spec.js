const { test, expect } = require('@playwright/test');

// "Comments to your teacher" used to reach the page's model only after a 1 s
// debounce, so a student who typed and pressed Submit straight away sent the old
// text. These drive the real course page with real key events, and never blur the
// box or pause before the next click: either would hide the bug.

// Courses made by the current test, removed afterwards so runs do not pile up.
let courseIds = [];
// Angular reports its own failures only here, and the page carries on regardless.
let consoleErrors = [];

test.beforeEach(async ({ page }) => {
  consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => consoleErrors.push('pageerror: ' + err.message));
});

test.afterEach(async ({ page }) => {
  for (const id of courseIds) {
    await page.request.delete(`/api/courses/${id}`);
  }
  courseIds = [];
  expect(consoleErrors, 'console errors:\n' + consoleErrors.join('\n')).toEqual([]);
});

async function api(page, method, path, body) {
  const res = await page.request.fetch(path, {
    method, headers: { 'Content-Type': 'application/json' },
    data: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  expect(res.status(), `${method} ${path}: ${JSON.stringify(json).slice(0, 300)}`).toBe(200);
  return json;
}

async function makeCourse(page, assignmentCount) {
  const rid = Math.random().toString(36).slice(2, 8);
  const { course } = await api(page, 'POST', '/api/courses',
    { name: 'comment ' + rid, description: 'assignment comment spec' });
  courseIds.push(course.id);

  const lessonRes = await api(page, 'POST', `/api/courses/${course.id}/lessons`, { name: 'lesson ' + rid });
  const lesson = lessonRes.lesson || lessonRes.data || lessonRes;

  const materials = [];
  for (let i = 1; i <= assignmentCount; i++) {
    // '_blank_' makes the server mint a starter trinket, and the date flags must be
    // present or submitting fails (see lti-review-panel.spec.js).
    const matRes = await api(page, 'POST', `/api/courses/${course.id}/lessons/${lesson.id}/materials`,
      { name: `assignment ${i} ${rid}`, type: 'assignment', lang: 'python3', trinketId: '_blank_',
        submissionsDueEnabled: false, submissionsCutoffEnabled: false,
        availableOnEnabled: false, hideAfterEnabled: false });
    materials.push(matRes.material || matRes.data || matRes);
  }

  // The student view. /{owner}/courses/{slug} gives the owner the editor instead.
  const url = (m) => `/u/${course.ownerSlug}/classes/${course.slug}#/${lesson.slug}/${m.slug}`;
  return { materials, url };
}

const commentBox = (page) => page.locator('trinket-assignment textarea');
const submitLink = (page) => page.locator('trinket-assignment .submit-button');
const outlineItem = (page, material) => page.locator('#outline .material-title', { hasText: material.name });

// The directive is reused between assignments, so wait for the heading as well as
// the controls: otherwise the previous assignment's enabled state would satisfy us.
async function ready(page, material) {
  await expect(page.locator('#material h1.subheader')).toContainText(material.name);
  await expect(submitLink(page)).not.toHaveClass(/(^|\s)disabled(\s|$)/, { timeout: 30_000 });
  await expect(commentBox(page)).toBeEnabled();
}

async function start(page, material) {
  await page.locator('trinket-assignment a', { hasText: /start assignment/i }).click();
  await ready(page, material);
}

// The caller's own records for this material: the working copy and any submissions.
async function stored(page, material) {
  const res = await api(page, 'GET', `/api/submissions/${material.id}`);
  return res.data || res;
}
const text = (record) => (record && record.comments[0] ? record.comments[0].commentText : '');
const submittedText = async (page, material) =>
  text((await stored(page, material)).find((s) => s.submissionState === 'submitted'));
const workingText = async (page, material) =>
  text((await stored(page, material)).find((s) => ['started', 'modified'].includes(s.submissionState)));

// A first submission and an update of it go to different routes.
const ROUTES = {
  create: /\/materials\/[^/]+\/submissions$/,
  update: /\/api\/submissions\/[^/]+$/
};
const answered = (page, kind) => page.waitForResponse((r) => r.request().method() === 'POST'
  && ROUTES[kind].test(new URL(r.url()).pathname));

// Click Submit/Update at once and wait for the server to answer.
async function submit(page, kind) {
  const [res] = await Promise.all([answered(page, kind), submitLink(page).click()]);
  expect(res.status()).toBe(200);
}

// Every autosave of the comment sent from now on.
function watchAutosaves(page) {
  const saves = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /^\/api\/comments\/[^/]+$/.test(new URL(r.url()).pathname)) {
      saves.push(r.postDataJSON().comments);
    }
  });
  return saves;
}

// Replace whatever is in the box by typing over it, as a person would.
async function retype(page, value) {
  await commentBox(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  if (value) await commentBox(page).pressSequentially(value);
  else await page.keyboard.press('Backspace');
}

test.describe('assignment comment to the teacher', () => {
  test('a comment typed just before Submit is saved with the submission', async ({ page }) => {
    const { materials: [material], url } = await makeCourse(page, 1);
    await page.goto(url(material));
    await start(page, material);

    await commentBox(page).pressSequentially('please check my loop');
    await submit(page, 'create');

    expect(await submittedText(page, material)).toBe('please check my loop');
  });

  test('a comment edited or cleared just before updating a submission is saved', async ({ page }) => {
    const { materials: [material], url } = await makeCourse(page, 1);
    await page.goto(url(material));
    await start(page, material);

    await commentBox(page).pressSequentially('first version');
    await submit(page, 'create');
    // Soft, so a failure here still lets the update path below be exercised.
    expect.soft(await submittedText(page, material)).toBe('first version');
    // The next click only updates once the page has listed the first submission.
    await expect(page.locator('trinket-assignment [role="tab"]', { hasText: 'Submission #1' })).toBeVisible();

    await retype(page, 'second version');
    await submit(page, 'update');
    expect.soft(await submittedText(page, material)).toBe('second version');

    await retype(page, '');
    await submit(page, 'update');
    expect(await submittedText(page, material)).toBe('');
    // Updating must replace the submission, not add to it.
    expect((await stored(page, material)).filter((s) => s.submissionState === 'submitted')).toHaveLength(1);
  });

  test('switching assignment right after typing saves the comment to the first assignment', async ({ page }) => {
    const { materials: [first, second], url } = await makeCourse(page, 2);
    await page.goto(url(first));
    await start(page, first);
    await outlineItem(page, second).click();
    await start(page, second);
    await outlineItem(page, first).click();
    await ready(page, first);

    await commentBox(page).pressSequentially('only for the first one');
    await outlineItem(page, second).click();
    await ready(page, second);

    await expect.poll(() => workingText(page, first)).toBe('only for the first one');
    // Longer than the debounce, so a late save to the wrong assignment would show.
    await page.waitForTimeout(1500);
    expect(await workingText(page, second)).toBe('');
    await expect(commentBox(page)).toHaveValue('');
  });

  test('pausing after typing autosaves the comment once', async ({ page }) => {
    const { materials: [material], url } = await makeCourse(page, 1);
    await page.goto(url(material));
    await start(page, material);

    const saves = watchAutosaves(page);

    const saved = page.waitForResponse((r) => /\/api\/comments\/[^/]+$/.test(new URL(r.url()).pathname));
    await commentBox(page).pressSequentially('saved while I think', { delay: 50 });
    expect((await saved).status()).toBe(200);
    // Leaving the box also saves, but there is nothing new to save by now.
    await page.locator('#material h1.subheader').click();
    // Long enough for a second, unwanted save to have been sent.
    await page.waitForTimeout(1500);

    expect(saves).toEqual(['saved while I think']);
    expect(await workingText(page, material)).toBe('saved while I think');
  });

  // Code edits reach the page as window messages from the embedded editor, not as
  // clicks, so the button has to be refreshed by the message handler itself.
  test('editing code after submitting brings the submit label back', async ({ page }) => {
    const { materials: [material], url } = await makeCourse(page, 1);
    await page.goto(url(material));
    await start(page, material);
    const editor = page.frameLocator('trinket-assignment iframe.student-assignment')
      .locator('.ace_content').first();

    // The first autosave adds "Original Version" with a page refresh of its own,
    // which would hide a missing one below. Get it over with before submitting.
    await editor.click();
    await page.keyboard.type('# before');
    await expect(page.getByText('Original Version')).toBeVisible();
    await submit(page, 'create');
    await expect(submitLink(page)).toContainText('Submitted');

    await editor.click();
    await page.keyboard.type('# after');
    await expect(submitLink(page)).toContainText('Submit Your Code');
  });

  // Assistive tools can activate a link while focus stays in the text box, so the
  // submit cannot count on the box having been left.
  test('submitting without moving focus still sends the typed comment', async ({ page }) => {
    const { materials: [material], url } = await makeCourse(page, 1);
    await page.goto(url(material));
    await start(page, material);
    const saves = watchAutosaves(page);

    await commentBox(page).pressSequentially('sent from the keyboard');
    await expect(commentBox(page)).toBeFocused();
    const [res] = await Promise.all([
      answered(page, 'create'),
      submitLink(page).evaluate((el) => el.click()),
    ]);
    expect(res.status()).toBe(200);

    expect(await submittedText(page, material)).toBe('sent from the keyboard');
    // Longer than the debounce, so a second autosave would show.
    await page.waitForTimeout(1500);
    expect(saves).toEqual(['sent from the keyboard']);
  });

  test('a comment changed while the submission is in flight is not shown as submitted', async ({ page }) => {
    const { materials: [material], url } = await makeCourse(page, 1);
    await page.goto(url(material));
    await start(page, material);

    // Hold the submit until the newer text has been typed and the box left.
    async function submitThenType(kind, newer) {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      const matches = (u) => ROUTES[kind].test(u.pathname);
      await page.route(matches, async (route) => {
        if (route.request().method() === 'POST') await held;
        await route.continue();
      });
      const response = answered(page, kind);
      await submitLink(page).click();
      await retype(page, newer);
      await page.locator('#material h1.subheader').click();
      release();
      expect((await response).status()).toBe(200);
      // The page applies the answer half a second after it arrives.
      await page.waitForTimeout(1000);
      await page.unroute(matches);
    }

    await commentBox(page).pressSequentially('first');
    await submitThenType('create', 'second');
    await expect(page.locator('trinket-assignment [role="tab"]', { hasText: 'Submission #1' })).toBeVisible();
    await expect(submitLink(page)).not.toContainText('Submitted');

    await submitThenType('update', 'third');
    await expect(submitLink(page)).not.toContainText('Submitted');

    // With nothing changed on the way, it does say so.
    await submit(page, 'update');
    await expect(submitLink(page)).toContainText('Submitted');
    expect(await submittedText(page, material)).toBe('third');
  });
});
