/**
 * Data-minimisation notices (src/constants/privacyNotices.ts): a short notice
 * by the free-text fields and the delivery photo action. They are static, so
 * every build shows them whatever the server's settings. The screens import
 * React Native, so each notice's placement is checked in the screen's source:
 * it must sit inside the markup of its own field. Run with `npm test` in
 * packages/mobile.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DELIVERY_PHOTO_NOTICE, HEALTH_NOTICE } from '../src/constants/privacyNotices.ts';

const MOBILE = path.resolve(import.meta.dirname, '..');
const source = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8');

test('the notices are the agreed short sentences', () => {
  assert.equal(HEALTH_NOTICE, 'Do not enter health or family information.');
  assert.equal(DELIVERY_PHOTO_NOTICE, 'Photograph the delivery only, not people.');
  for (const text of [HEALTH_NOTICE, DELIVERY_PHOTO_NOTICE]) assert.ok(text.length <= 60, text);
});

test('the notices are static: the constants module reads no setting', () => {
  assert.doesNotMatch(source('src/constants/privacyNotices.ts'), /^\s*import\b/m);
});

/**
 * The markup of one field: from `anchor` (which must be unique in the file) to
 * the start of the next field, or `limit` characters.
 */
function fieldMarkup(text: string, anchor: string, limit = 900): string {
  const at = text.indexOf(anchor);
  assert.notEqual(at, -1, `not found: ${anchor}`);
  assert.equal(text.indexOf(anchor, at + 1), -1, `not unique: ${anchor}`);
  const from = at + anchor.length;
  const next = ['<TextInput', '<Input', '<Button', '<TouchableOpacity style={styles.cameraBtn}']
    .map((marker) => text.indexOf(marker, from))
    .filter((i) => i !== -1);
  const end = Math.min(from + limit, ...next);
  return text.slice(at, end);
}

const PLACEMENTS: Array<{ name: string; screen: string; anchor: string; notice: string }> = [
  { name: 'attendance notes', screen: 'app/(tabs)/attendance.tsx', anchor: 'accessibilityLabel="Notes"', notice: '<FieldNotice text={HEALTH_NOTICE} />' },
  { name: 'labour notes', screen: 'app/(tabs)/labour.tsx', anchor: 'label="Notes (optional)"', notice: 'hint={HEALTH_NOTICE}' },
  { name: 'schedule delay or block reason', screen: 'app/(tabs)/schedule.tsx', anchor: "accessibilityLabel={status === 'blocked' ? 'Block reason' : 'Delay reason'}", notice: '<FieldNotice text={HEALTH_NOTICE} />' },
  { name: 'schedule execution notes', screen: 'app/(tabs)/schedule.tsx', anchor: 'accessibilityLabel="Execution notes"', notice: '<FieldNotice text={HEALTH_NOTICE} />' },
  { name: 'instruction description', screen: 'app/(tabs)/projects.tsx', anchor: '<Input label="Description"', notice: 'hint={HEALTH_NOTICE}' },
  { name: 'delivery photo action', screen: 'app/(tabs)/deliveries.tsx', anchor: 'Delivery Photo (optional)', notice: '<FieldNotice text={DELIVERY_PHOTO_NOTICE}' },
];

for (const p of PLACEMENTS) {
  test(`the notice sits by the ${p.name}`, () => {
    const text = source(p.screen);
    assert.ok(fieldMarkup(text, p.anchor).includes(p.notice), `${p.screen}: ${p.notice} is not by ${p.anchor}`);
    assert.match(text, /from '\.\.\/\.\.\/src\/constants\/privacyNotices'/);
  });
}

test('the shared Input shows a hint under the field, and the notice component renders its text', () => {
  const input = source('src/components/Input.tsx');
  assert.match(input, /hint\?:\s+string;/);
  assert.match(input, /\{hint && !error \? <Text style=\{styles\.hint\}>\{hint\}<\/Text> : null\}/);
  assert.match(source('src/components/FieldNotice.tsx'), /<Text style=\{\[styles\.notice, style\]\}>\{text\}<\/Text>/);
});

test('the app has no emergency contact or incident fields', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(MOBILE, 'app'));
  walk(path.join(MOBILE, 'src'));
  assert.ok(files.length > 20);
  const offenders = files.filter((f) => /emergencyContact|incidents?\b/i.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
});
