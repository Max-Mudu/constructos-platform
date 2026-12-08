/**
 * Statuses are shown with their labels, never as the API value
 * (`partially_accepted`): the delivery cards and the delivery detail
 * (src/utils/deliveryStatus.ts, used by app/(tabs)/deliveries.tsx), and the
 * site list in app/(tabs)/projects.tsx. The screens import React Native, so
 * their wiring is checked in their source. Run with `npm test` in
 * packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACCEPTANCE_STATUS_LABEL, NO_ACCEPTANCE_LABEL, acceptanceStatusLabel,
} from '../src/utils/deliveryStatus.ts';

const MOBILE = path.resolve(import.meta.dirname, '..');
const source = (rel: string) => fs.readFileSync(path.join(MOBILE, rel), 'utf8');

/** The AcceptanceStatus values, read from the shared type rather than repeated here. */
function acceptanceValues(): string[] {
  const m = /export type AcceptanceStatus\s*=\s*([^;]+);/.exec(source('src/types/index.ts'));
  assert.ok(m, 'AcceptanceStatus type not found');
  return [...m[1]!.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!);
}

describe('delivery acceptance labels', () => {
  test('every acceptance status has its label, spelled out here', () => {
    assert.deepEqual(acceptanceValues().sort(), ['accepted', 'partially_accepted', 'rejected']);
    assert.deepEqual(
      acceptanceValues().map((v) => acceptanceStatusLabel(v as never)),
      acceptanceValues().map((v) => ({ accepted: 'Accepted', partially_accepted: 'Partially Accepted', rejected: 'Rejected' } as Record<string, string>)[v]),
    );
    assert.deepEqual(Object.keys(ACCEPTANCE_STATUS_LABEL).sort(), acceptanceValues().sort());
  });

  test('no label is an API value: no underscore, starts with a capital letter', () => {
    for (const v of acceptanceValues()) {
      const label = acceptanceStatusLabel(v as never);
      assert.notEqual(label, v);
      assert.doesNotMatch(label, /_/);
      assert.match(label, /^[A-Z]/);
    }
  });

  test('no decision yet reads "Pending", like the filter chip', () => {
    assert.equal(NO_ACCEPTANCE_LABEL, 'Pending');
    assert.equal(acceptanceStatusLabel(null), 'Pending');
    assert.equal(acceptanceStatusLabel(undefined), 'Pending');
  });

  test('a status this app does not know yet is shown in words, not raw', () => {
    assert.equal(acceptanceStatusLabel('returned_to_supplier' as never), 'Returned to supplier');
  });
});

describe('the screens show labels, not API values', () => {
  const deliveries = source('app/(tabs)/deliveries.tsx');
  const projects = source('app/(tabs)/projects.tsx');

  test('delivery cards: the badge shows the acceptance label', () => {
    assert.match(deliveries, /<Badge\s+label=\{acceptanceStatusLabel\(item\.acceptanceStatus\)\}/);
    assert.doesNotMatch(deliveries, /label=\{item\.acceptanceStatus/);
  });

  test('delivery detail: the status pill shows the acceptance label, the buttons keep their action wording', () => {
    assert.match(deliveries, /\{acceptanceStatusLabel\(acptCfg\.value\)\}/);
    assert.doesNotMatch(deliveries, />\{acptCfg\.label\}</);
    assert.match(deliveries, /label: 'Partial Accept'/);
  });

  test('no status, role, type or condition value is rendered as text in deliveries.tsx', () => {
    assert.doesNotMatch(deliveries, />\s*\{[\w.?]*\.(acceptanceStatus|inspectionStatus|condition|status)\}\s*</);
  });

  test('site list: the badge shows the status label, as the site detail does', () => {
    assert.doesNotMatch(projects, /label=\{item\.status \?\? 'active'\}/);
    assert.match(projects, /<Badge\s+label=\{PROJECT_STATUS\[item\.status \?\? 'active'\]\?\.label \?\? /);
  });
});
