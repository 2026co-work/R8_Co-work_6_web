'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson } = require('./e2e-harness.cjs');

test('SYNC-01: writeJsonIfChanged skips disk write and preserves timestamps when content is unchanged', async () => {
  const { writeJsonIfChanged } = await import('../scripts/lib/sync-utils.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-sync-'));
  const target = path.join(tmpDir, 'sample.json');

  const first = await writeJsonIfChanged(target, {
    meta: { title: 'Test', updatedAt: '2026-12-01T00:00:00.000Z', fetchedAt: '2026-12-01T00:00:00.000Z' },
    items: [1, 2, 3]
  });
  assert.equal(first.changed, true);

  const second = await writeJsonIfChanged(target, {
    meta: { title: 'Test', updatedAt: '2026-12-09T09:00:00.000Z', fetchedAt: '2026-12-09T09:00:00.000Z' },
    items: [1, 2, 3]
  });
  assert.equal(second.changed, false);
  assert.equal(second.data.meta.updatedAt, '2026-12-01T00:00:00.000Z');

  const third = await writeJsonIfChanged(target, {
    meta: { title: 'Test', updatedAt: '2026-12-09T10:00:00.000Z', fetchedAt: '2026-12-09T10:00:00.000Z' },
    items: [1, 2, 3, 4]
  });
  assert.equal(third.changed, true);
  assert.equal(third.data.meta.updatedAt, '2026-12-09T10:00:00.000Z');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SYNC-02: resolveActiveTermFromCalendar selects zenki or kouki dynamically by date', async () => {
  const { resolveActiveTermFromCalendar } = await import('../scripts/lib/sync-utils.mjs');
  const cal = readJson('dist-data/calendar.json');

  const may = resolveActiveTermFromCalendar(cal, new Date('2026-05-15T12:00:00+09:00'));
  assert.equal(may.termKey, 'zenki');
  assert.equal(may.term, '前期');

  const dec = resolveActiveTermFromCalendar(cal, new Date('2026-12-09T12:00:00+09:00'));
  assert.equal(dec.termKey, 'kouki');
  assert.equal(dec.term, '後期');
});

test('SYNC-03: verifyLessonsDataset validates full dist-data/lessons.json dataset', async () => {
  const { verifyLessonsDataset } = await import('../scripts/verify-lessons.mjs');
  const lessons = readJson('dist-data/lessons.json');
  const check = verifyLessonsDataset(lessons);
  assert.equal(check.ok, true, `Verification errors: ${check.errors.join('; ')}`);
  assert.ok(check.checkedCount >= 11);

  const broken = verifyLessonsDataset([{ id: 'only-one' }]);
  assert.equal(broken.ok, false);
});

test('SYNC-04: resolveLessonsArgs avoids -2.pdf downgrade and handles alreadySynced, download failure, missing data, and fresh download', async () => {
  const { resolveLessonsArgs } = await import('../scripts/build-data.mjs');
  const targetFile = 'R8_koukijikanwari_20260924-3.pdf';
  const targetUrl = `https://www.akashi.ac.jp/guide/o7en060000000c2u-att/${targetFile}`;
  const sampleLinks = {
    pages: [{
      id: 'lesson',
      items: [{
        title: '令和8年度後期時間割',
        fileName: targetFile,
        url: targetUrl,
        term: '後期',
        fiscalYear: 2026,
        updatedDate: '2026-10-01'
      }]
    }]
  };

  const withFixture = async (fn) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-resolve-'));
    const distDir = path.join(tmpRoot, 'dist-data');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'timetable-links.json'), JSON.stringify(sampleLinks), 'utf-8');
    try {
      await fn(tmpRoot, distDir);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };

  // 1) alreadySynced without downloads/ or sources/ -> verify_existing (never parse with empty args)
  await withFixture(async (tmpRoot, distDir) => {
    fs.writeFileSync(path.join(distDir, 'timetable-lessons.json'), JSON.stringify({ meta: { sourceFile: targetFile }, lessons: [{ id: 'l1' }] }), 'utf-8');
    fs.writeFileSync(path.join(distDir, 'lessons.json'), JSON.stringify([{ id: 'l1' }]), 'utf-8');
    let dlCalled = false;
    const res = await resolveLessonsArgs({
      projectRoot: tmpRoot,
      distDataDir: distDir,
      downloadFn: async () => { dlCalled = true; }
    });
    assert.equal(dlCalled, false);
    assert.deepEqual(res, { mode: 'verify_existing', args: [] });
  });

  // 2) download throws while valid timetable-lessons.json + lessons.json exist -> verify_existing
  await withFixture(async (tmpRoot, distDir) => {
    fs.writeFileSync(path.join(distDir, 'timetable-lessons.json'), JSON.stringify({ meta: { sourceFile: 'older.pdf' }, lessons: [{ id: 'l1' }] }), 'utf-8');
    fs.writeFileSync(path.join(distDir, 'lessons.json'), JSON.stringify([{ id: 'l1' }]), 'utf-8');
    const res = await resolveLessonsArgs({
      projectRoot: tmpRoot,
      distDataDir: distDir,
      downloadFn: async () => { throw new Error('network error'); }
    });
    assert.deepEqual(res, { mode: 'verify_existing', args: [] });
  });

  // 3) download throws and existing timetable-lessons.json or lessons.json is missing/invalid -> error
  await withFixture(async (tmpRoot, distDir) => {
    fs.writeFileSync(path.join(distDir, 'timetable-lessons.json'), '{invalid-json', 'utf-8');
    const res = await resolveLessonsArgs({
      projectRoot: tmpRoot,
      distDataDir: distDir,
      downloadFn: async () => { throw new Error('network error'); }
    });
    assert.equal(res.mode, 'error');
    assert.match(res.reason, /Failed to download/);
  });

  // 4) download succeeds -> parse with downloaded PDF path and metadata args
  await withFixture(async (tmpRoot, distDir) => {
    const res = await resolveLessonsArgs({
      projectRoot: tmpRoot,
      distDataDir: distDir,
      downloadFn: async (_url, dest) => {
        fs.writeFileSync(dest, 'pdf-bytes', 'utf-8');
      }
    });
    assert.equal(res.mode, 'parse');
    assert.equal(res.args[0], path.join(tmpRoot, 'downloads', 'lesson', targetFile));
    assert.ok(res.args.includes('--term=後期'));
    assert.ok(res.args.includes('--fiscal-year=2026'));
    assert.ok(res.args.includes(`--source-url=${targetUrl}`));
  });
});

test('SYNC-05: resolveActiveTermFromCalendar handles dates outside FY2026 calendar window (e.g. Mar 2026 / Apr 2027)', async () => {
  const { resolveActiveTermFromCalendar } = await import('../scripts/lib/sync-utils.mjs');
  const cal = readJson('dist-data/calendar.json');

  const mar2026 = resolveActiveTermFromCalendar(cal, new Date('2026-03-15T12:00:00+09:00'));
  assert.equal(mar2026.termKey, 'kouki');
  assert.equal(mar2026.term, '後期');

  const apr2027 = resolveActiveTermFromCalendar(cal, new Date('2027-04-15T12:00:00+09:00'));
  assert.equal(apr2027.termKey, 'zenki');
  assert.equal(apr2027.term, '前期');
});
