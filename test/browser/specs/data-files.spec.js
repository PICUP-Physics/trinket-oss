const { test, expect } = require('@playwright/test');

// A data file in a tab can be read by the program: open(), np.loadtxt(),
// pd.read_csv(). Which files qualify is unit-tested (test/unit/python-files);
// this proves they reach Python on BOTH runtimes, since each writes them itself.
const consoleText = (page) => page.evaluate(() => document.querySelector('#console-output')?.innerText || '');

async function open(page, runtime, code) {
  await page.goto('/embed/python3?runtime=' + runtime);
  await expect(page.locator('.ace_editor').first()).toBeVisible();
  await page.evaluate((src) => document.querySelector('.ace_editor').env.editor.setValue(src, 1), code);
}
// What the upload button does with the file it has read.
const setFile = (page, name, content) => page.evaluate(([n, c]) => {
  $('#editor').data('trinket-codeEditor').addFile({ name: n, content: c }, { override: true });
}, [name, content]);

async function run(page, wanted) {
  await page.locator('.run-it').first().click();
  await expect(async () => { expect(await consoleText(page)).toMatch(wanted); }).toPass({ timeout: 120_000 });
  await expect(page.locator('.stop-it').first()).toBeHidden({ timeout: 30_000 });
  return consoleText(page);
}

for (const runtime of ['main', 'worker']) {
  test.describe('data files, runtime=' + runtime, () => {
    test('open, numpy and pandas read an uploaded CSV, and an edit shows on the next run', async ({ page }) => {
      test.setTimeout(240_000);
      await open(page, runtime, [
        'import numpy as np', 'import pandas as pd',
        'print("LINES", len(open("rc data.csv").readlines()))',
        'print("NUMPY", np.loadtxt("rc data.csv", delimiter=",", skiprows=1).sum())',
        'print("PANDAS", list(pd.read_csv("rc data.csv").columns), "FINI")'].join('\n'));
      await page.locator('#file-upload').setInputFiles({
        name: 'rc data.csv', mimeType: 'text/csv', buffer: Buffer.from('t,v\n0,5\n1,3\n') });
      await expect(page.locator('.tab-nav')).toContainText('rc data.csv');

      const first = await run(page, /FINI|Error/);
      expect(first).toContain('LINES 3');
      expect(first).toContain('NUMPY 9.0');
      expect(first).toContain("PANDAS ['t', 'v'] FINI");
      expect(await page.evaluate(() => window.__trinketRuntime)).toBe(runtime);

      await setFile(page, 'rc data.csv', 't,v\n0,50\n');
      expect(await run(page, /NUMPY 50\.0[\s\S]*FINI|Error/)).toContain('LINES 2');
    });

    test('a file that is too big says so, and its older copy is not read instead', async ({ page }) => {
      test.setTimeout(240_000);
      await open(page, runtime, 'print("READ", len(open("big.txt").read()))');
      await setFile(page, 'big.txt', 'small');
      expect(await run(page, /READ \d+|Error/)).toContain('READ 5');

      await setFile(page, 'big.txt', 'x'.repeat(1_000_001));
      const text = await run(page, /READ 1|FileNotFoundError/);
      expect(text).toContain('big.txt is too big for Python to open here');
      expect(text).toContain('FileNotFoundError');
    });
  });
}
