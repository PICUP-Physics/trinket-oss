'use strict';
// Which of the editor's files a Python program can open. One rule for both
// runtimes: syncFilesToFS() (main thread) and runInWorker() both ask here.
const { pythonFiles, tooBigNotice, MAX_DATA_FILE_CHARS } = require('../../public/js/embed/runtime-router.js');

const names = (files) => Object.keys(pythonFiles(files).files).sort();

describe('pythonFiles', () => {
  it('passes data files through with their contents', () => {
    const r = pythonFiles({ 'main.py': 'x', 'rc.csv': 't,v\n0,1\n' });
    expect(r.files).toEqual({ 'main.py': 'x', 'rc.csv': 't,v\n0,1\n' });
    expect(r.tooBig).toEqual([]);
  });

  it('allows csv, tsv, txt, dat and json, in any letter case', () => {
    const ok = ['a.csv', 'b.tsv', 'c.txt', 'd.dat', 'e.json', 'F.CSV', 'g.Txt'];
    expect(names(Object.fromEntries(ok.map((n) => [n, '1'])))).toEqual(ok.slice().sort());
  });

  it('allows the names downloads really have', () => {
    expect(names({ 'rc data (1).csv': '1', 'run-2.final.txt': '1' })).toEqual(['rc data (1).csv', 'run-2.final.txt']);
  });

  it('leaves out every other type', () => {
    expect(names({ 'page.html': '1', 'notes.md': '1', 'csv': '1', 'x.csv.zip': '1', 'y.wasm': '1' })).toEqual([]);
  });

  it('refuses slashes, backslashes and ..', () => {
    expect(names({ '/etc/a.csv': '1', 'd/a.csv': '1', 'd\\a.csv': '1', '../a.csv': '1', '..a.csv': '1' })).toEqual([]);
  });

  it('keeps every .py file whatever its name or size, as before', () => {
    const big = 'x'.repeat(MAX_DATA_FILE_CHARS + 1);
    const r = pythonFiles({ 'helper.py': big, 'odd name.py': '1' });
    expect(Object.keys(r.files).sort()).toEqual(['helper.py', 'odd name.py']);
    expect(r.tooBig).toEqual([]);
  });

  it('reports a data file over the cap instead of passing it', () => {
    const r = pythonFiles({ 'at.csv': 'x'.repeat(MAX_DATA_FILE_CHARS), 'over.csv': 'x'.repeat(MAX_DATA_FILE_CHARS + 1) });
    expect(Object.keys(r.files)).toEqual(['at.csv']);
    expect(r.tooBig).toEqual([{ name: 'over.csv', length: MAX_DATA_FILE_CHARS + 1 }]);
  });

  it('copes with no files and with an empty file', () => {
    expect(pythonFiles(undefined)).toEqual({ files: {}, tooBig: [] });
    expect(pythonFiles({ 'empty.csv': '' }).files).toEqual({ 'empty.csv': '' });
  });

  it('does not change the map it is given', () => {
    const files = { 'main.py': '1', 'page.html': '2' };
    pythonFiles(files);
    expect(files).toEqual({ 'main.py': '1', 'page.html': '2' });
  });
});

describe('tooBigNotice', () => {
  it('names each file and the limit', () => {
    expect(tooBigNotice([{ name: 'over.csv', length: 1234567 }])).toBe(
      'over.csv is too big for Python to open here (1,234,567 characters; the limit is 1,000,000).\n');
  });
  it('says nothing when nothing is too big', () => {
    expect(tooBigNotice([])).toBe('');
  });
});
