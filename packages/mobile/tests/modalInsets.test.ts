/**
 * Form modals and Profile's pickers keep their last control above the Android
 * navigation bar (src/utils/modalInsets.ts, wired in
 * src/hooks/useAppBarInset.ts). An Android Modal is drawn edge to edge, so on
 * a phone with 3-button navigation the last button of a form, at full scroll,
 * sat behind the bar and a tap on it reached Back or Home. iOS gets no extra
 * padding. Run with `npm test` in packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { modalBottomInset, modalTopInset } from '../src/utils/modalInsets.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** A phone with 3-button navigation (48 dp bar) and an iPhone with a home indicator. */
const ANDROID = { top: 24, bottom: 48, left: 0, right: 0 };
const IPHONE = { top: 59, bottom: 34, left: 0, right: 0 };

/** The text of each <Modal>…</Modal> (the app does not nest them). */
function modalBlocks(src: string): string[] {
  const blocks: string[] = [];
  for (const m of src.matchAll(/<Modal\b/g)) {
    const end = src.indexOf('</Modal>', m.index);
    assert.ok(end > m.index, 'every <Modal> is closed');
    blocks.push(src.slice(m.index, end));
  }
  return blocks;
}

/** The body of a top-level component function, up to the next top-level function. */
function component(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const next = src.slice(start + 1).search(/\n(export default )?function /);
  return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next);
}

/** The ScrollView that holds a form, from its opening tag to its closing tag. */
function scrollView(block: string): { open: string; body: string } {
  const start = block.indexOf('<ScrollView');
  const end = block.lastIndexOf('</ScrollView>');
  assert.ok(start >= 0 && end > start, 'the form scrolls');
  const openEnd = block.indexOf('>', block.indexOf('contentContainerStyle', start));
  return { open: block.slice(start, openEnd + 1), body: block.slice(openEnd + 1, end) };
}

describe('the inset rules', () => {
  test('Android: the bottom padding is the navigation bar inset', () => {
    assert.deepEqual(modalBottomInset('android', ANDROID), { paddingBottom: 48 });
    // Gesture navigation reports a smaller inset, and a hidden bar none.
    assert.deepEqual(modalBottomInset('android', { ...ANDROID, bottom: 16 }), { paddingBottom: 16 });
    assert.deepEqual(modalBottomInset('android', { ...ANDROID, bottom: 0 }), { paddingBottom: 0 });
  });

  test('iOS: nothing is added at the bottom (the page sheets keep their layout)', () => {
    assert.deepEqual(modalBottomInset('ios', IPHONE), { paddingBottom: 0 });
    assert.deepEqual(modalBottomInset('web', ANDROID), { paddingBottom: 0 });
  });

  test('the top padding keeps its rule: the status bar inset on Android only', () => {
    assert.deepEqual(modalTopInset('android', ANDROID), { paddingTop: 24 });
    assert.deepEqual(modalTopInset('ios', IPHONE), { paddingTop: 0 });
  });

  test('the rules module has no imports, so these tests run the code the app runs', () => {
    assert.doesNotMatch(source('src/utils/modalInsets.ts'), /^\s*import\b/m);
  });
});

describe('the hooks', () => {
  test('useModalBottomInset and useModalTopInset pass the platform and the safe-area insets to the rules', () => {
    const hook = source('src/hooks/useAppBarInset.ts');
    assert.match(hook, /import \{ useSafeAreaInsets \} from 'react-native-safe-area-context';/);
    assert.match(hook, /export function useModalBottomInset\(\): \{ paddingBottom: number \} \{\s*return modalBottomInset\(Platform\.OS, useSafeAreaInsets\(\)\);\s*\}/);
    assert.match(hook, /export function useModalTopInset\(\): \{ paddingTop: number \} \{\s*return modalTopInset\(Platform\.OS, useSafeAreaInsets\(\)\);\s*\}/);
  });
});

describe('New Labour Entry and New Delivery', () => {
  for (const [file, name, button] of [
    ['app/(tabs)/labour.tsx', 'CreateLabourModal', 'Create Entry'],
    ['app/(tabs)/deliveries.tsx', 'CreateDeliveryModal', 'Create Delivery'],
  ] as const) {
    test(`${name}: "${button}" is the last control of a form that adds the inset to its 20 dp padding`, () => {
      const body = component(source(file), name);
      assert.match(body, /const modalBottomInset = useModalBottomInset\(\);/);
      const [block] = modalBlocks(body);
      assert.ok(block, `${name} renders a Modal`);
      const form = scrollView(block);
      assert.match(form.open, /contentContainerStyle=\{\{ padding: 20, paddingBottom: 20 \+ modalBottomInset\.paddingBottom \}\}/);
      // The button is the ScrollView's last child, so the bottom padding is what lifts it.
      assert.match(form.body, new RegExp(`<Button title="${button}"[^>]*/>\\s*$`));
    });
  }
});

describe('every modal in the app', () => {
  const files: string[] = [];
  (function walk(dir: string) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (rel.endsWith('.tsx')) files.push(rel);
    }
  })('app');

  test('adds the bottom inset, except a dialog centred on the screen', () => {
    let checked = 0;
    for (const file of files) {
      const src = source(file);
      for (const block of modalBlocks(src)) {
        if (file === 'app/(tabs)/invoices.tsx') {
          // Dispute Invoice is a small card centred in the screen, far above the bar.
          assert.match(src, /modalOverlay:\s*\{[^}]*justifyContent: 'center'/);
          continue;
        }
        assert.match(block, /modalBottomInset/, `${file}: a Modal without the bottom inset`);
        assert.match(src, /const modalBottomInset = useModalBottomInset\(\);/, file);
        checked++;
      }
    }
    // Labour, Deliveries, Attendance, Inventory (2), Schedule (2), Profile pickers (2).
    assert.equal(checked, 9);
  });

  test('keeps the padding each form was designed with and adds the inset to it', () => {
    const designed = [
      ['app/(tabs)/attendance.tsx', 'M', 1],
      ['app/(tabs)/inventory.tsx', 'UM', 2],
      ['app/(tabs)/schedule.tsx', 'UM', 2],
    ] as const;
    for (const [file, styles, count] of designed) {
      const src = source(file);
      assert.match(src, /content: \{ padding: 20, paddingBottom: 56 \}/, file);
      const added = src.match(new RegExp(
        `contentContainerStyle=\\{\\[${styles}\\.content, \\{ paddingBottom: ${styles}\\.content\\.paddingBottom \\+ modalBottomInset\\.paddingBottom \\}\\]\\}`, 'g'));
      assert.equal(added?.length, count, file);
    }
  });

  test("Profile's project and site pickers pad their bottom sheet", () => {
    const src = source('app/(tabs)/profile.tsx');
    assert.match(src, /sheet: \{[^}]*maxHeight: '65%'/);
    assert.equal(src.match(/<View style=\{\[M\.sheet, modalBottomInset\]\}>/g)?.length, 2);
  });
});
