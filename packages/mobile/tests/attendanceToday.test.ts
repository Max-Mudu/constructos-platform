/**
 * The supervisor's Daily Attendance screen (app/(tabs)/attendance.tsx) lists
 * only today's records. It is headed with today's date and says "No records
 * today" when empty, but it asked the API for every record of the site: earlier
 * days were listed (a worker marked present on an earlier day showed as
 * present today) and counted in the totals. The API's list takes
 * ?date=YYYY-MM-DD; the screen now sends today's business date.
 * Run with `npm test` in packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { businessToday } from '../src/utils/businessDate.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const screen = fs.readFileSync(path.join(ROOT, 'app/(tabs)/attendance.tsx'), 'utf8');

/** The body of a top-level function, up to the next top-level function. */
function body(name: string): string {
  const start = screen.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const next = screen.slice(start + 1).search(/\n(export default )?function /);
  return next < 0 ? screen.slice(start) : screen.slice(start, start + 1 + next);
}

const supervisor = body('SupervisorAttendance');

describe('the list request', () => {
  test("asks for today's records only: { date: businessToday() }", () => {
    assert.match(
      supervisor,
      /async function loadRecords\(projectId: string, siteId: string\) \{\s*try \{\s*const r = await attendanceApi\.list\(projectId, siteId, \{ date: businessToday\(\) \}\);\s*setRecords\(r\);/,
    );
    assert.match(screen, /import \{ businessToday \} from '\.\.\/\.\.\/src\/utils\/businessDate';/);
  });

  test('it is the only list request of the screen and the only place the list is set', () => {
    assert.equal(screen.match(/attendanceApi\.list\(/g)?.length, 1);
    assert.equal(supervisor.match(/setRecords\(/g)?.length, 1);
  });
});

describe('every load of the list goes through loadRecords', () => {
  const paths: [string, RegExp][] = [
    ['first load, default project and site', /void loadRecords\(defProjId!, defSiteId!\);/],
    ['first load, first site of the first project', /async function loadSites\([\s\S]*?void loadRecords\(projectId, s\[0\]!\.id\);/],
    ['pull to refresh', /async function onRefresh\(\) \{[\s\S]*?await loadRecords\(selProj\.id, selSite\.id\);/],
    ['after a check-out', /async function handleCheckOut\([\s\S]*?await attendanceApi\.update\([^;]*;\s*await loadRecords\(selProj\.id, selSite\.id\);/],
    ['after an offline sync', /<OfflineSyncPanel onSynced=\{\(\) => \{ if \(selProj && selSite\) void loadRecords\(selProj\.id, selSite\.id\); \}\} \/>/],
    ['after Mark Attendance saves', /onSaved=\{\(\) => void loadRecords\(selProj\.id, selSite\.id\)\}/],
  ];
  for (const [what, pattern] of paths) {
    test(what, () => assert.match(supervisor, pattern));
  }

  test('and there is no other', () => {
    // The definition plus the six loads above.
    assert.equal(supervisor.match(/loadRecords\(/g)?.length, 1 + paths.length);
  });
});

describe('one "today" on the screen', () => {
  test('Mark Attendance saves with the same date the list asks for', () => {
    const modal = body('MarkAttendanceModal');
    assert.match(modal, /const today = businessToday\(\);\s*const data = \{\s*workerId,\s*date:\s*today,/);
  });

  test('the header shows the same day, also just after midnight and late at night', () => {
    // Header: new Date().toLocaleDateString(...), the phone's own calendar;
    // businessToday() without a time zone is the phone's calendar too.
    assert.match(supervisor, /const now\s*= new Date\(\);\s*const today = now\.toLocaleDateString\('en-GB',/);
    for (const now of [new Date(2026, 11, 19, 0, 5), new Date(2026, 11, 19, 12, 0), new Date(2026, 11, 19, 23, 55)]) {
      assert.equal(businessToday(undefined, now), '2026-12-19');
      assert.equal(now.toLocaleDateString('en-GB', { day: 'numeric', month: 'numeric', year: 'numeric' }), '19/12/2026');
    }
  });
});
