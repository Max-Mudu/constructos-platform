/**
 * Hours and quantities are saved as they were typed, or not at all. The forms
 * read them with parseFloat and a fallback: 0 or an empty field was saved as 8
 * hours or as a quantity of 1, "1,500" as 1 and "7,5" as 7. They now share
 * src/utils/numberInput.ts and refuse what is not a number within the API's
 * limits (labour, delivery and inventory.routes.ts in packages/api/src/routes).
 * The screens import React Native, so their wiring is checked in their source.
 * Run with `npm test` in packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseTypedNumber, refusedNumberMessage } from '../src/utils/numberInput.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

/** A top-level function of a screen, up to the next top-level function. */
function body(file: string, name: string): string {
  const src = fs.readFileSync(path.join(ROOT, 'app/(tabs)', file), 'utf8');
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const next = src.slice(start + 1).search(/\n(export default )?function /);
  return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next);
}

describe('reading a typed number', () => {
  const read = (...typed: string[]) => typed.map((text) => parseTypedNumber(text));
  const refused = (...typed: string[]) =>
    assert.deepEqual(read(...typed), typed.map(() => null), `refused: ${typed.map((t) => `"${t}"`).join(', ')}`);

  test('a plain number; spaces around it do not matter', () => {
    assert.deepEqual(read('1500', '7.5', '0.25', '.5', '0', ' 8 '), [1500, 7.5, 0.25, 0.5, 0, 8]);
  });

  test('a point is always the decimal sign', () => {
    assert.deepEqual(read('1.500', '12.000'), [1.5, 12]);
  });

  test('a comma is the decimal sign too, where it cannot mean thousands', () => {
    assert.deepEqual(
      read('7,5', '12,75', '0,250', '0,5', ',250', '1500,250', '1,5000'),
      [7.5, 12.75, 0.25, 0.5, 0.25, 1500.25, 1.5],
    );
  });

  test('a comma that can mean thousands is refused, not guessed', () => {
    refused('1,500', '12,000', '150,000', ' 1,500 ');
  });

  test('more than one separator is refused', () => {
    refused('1,500.5', '1.500,5', '1,500,000', '1.500.000', '7,,5');
  });

  test('anything else is refused', () => {
    refused('', ' ', 'abc', '8h', '-1', '+1', '1e3', '0x10', '1 500', '5.', '5,', '.', ',', 'Infinity', 'NaN');
  });
});

describe('what the person is told', () => {
  const RULE = 'Enter a number above 0';
  const told = (...typed: string[]) => typed.map((text) => refusedNumberMessage(text, RULE));

  test('a number refused for its comma: type it without one', () => {
    const typed = ['1,500', '12,000', '1,500,000', '1,500.5', '1.500,5'];
    assert.deepEqual(told(...typed), typed.map(() => 'Type the number without a comma, for example 1500'));
  });

  test('with an example that fits the field', () => {
    assert.equal(refusedNumberMessage('1,500', RULE, '8'), 'Type the number without a comma, for example 8');
  });

  test("anything else: the field's own rule, also for a number outside the limits that was typed with a comma", () => {
    const typed = ['', 'abc', '-1', '0', '0,0', '24,5'];
    assert.deepEqual(told(...typed), typed.map(() => RULE));
  });
});

describe('New Labour Entry', () => {
  const form = body('labour.tsx', 'CreateLabourModal');

  test('hours: above 0 and at most 24, checked before anything is saved, and sent as typed', () => {
    assert.match(
      form,
      /const hoursWorked = parseTypedNumber\(hours\);\s*if \(hoursWorked === null \|\| hoursWorked <= 0 \|\| hoursWorked > 24\) \{\s*Alert\.alert\('Validation', refusedNumberMessage\(hours, '[^']*above 0[^']*24[^']*', '8'\)\);\s*return;\s*\}[\s\S]*?setSaving\(true\);\s*const data = \{[^}]*\bhoursWorked,/,
    );
    assert.doesNotMatch(form, /parseFloat\(hours\)|\|\|\s*8\b/);
  });

  test('the daily rate, for the people who may set one: above 0, and sent as typed', () => {
    assert.match(
      form,
      /const dailyRate = parseTypedNumber\(rate\) \?\? 0;\s*if \(canSetRate && dailyRate <= 0\) \{\s*Alert\.alert\('Validation', refusedNumberMessage\(rate, 'Enter a valid daily rate'\)\);\s*return;\s*\}/,
    );
    assert.match(form, /\.\.\.\(canSetRate && \{ dailyRate \}\),/);
    assert.doesNotMatch(form, /parseFloat/);
  });

  test('the field still starts at 8', () => {
    assert.match(form, /const \[hours, setHours\] = useState\('8'\);/);
  });
});

describe('New Delivery', () => {
  const form = body('deliveries.tsx', 'CreateDeliveryModal');

  test('quantities: ordered above 0, delivered 0 or more, checked before anything is saved, and sent as typed', () => {
    assert.match(
      form,
      /const quantityOrdered = parseTypedNumber\(qtyOrdered\);\s*if \(quantityOrdered === null \|\| quantityOrdered <= 0\) \{\s*Alert\.alert\('Validation', refusedNumberMessage\(qtyOrdered, '[^']*above 0[^']*'\)\); return;\s*\}\s*const quantityDelivered = parseTypedNumber\(qtyDelivered\);\s*if \(quantityDelivered === null\) \{\s*Alert\.alert\('Validation', refusedNumberMessage\(qtyDelivered, '[^']*0 or more[^']*'\)\); return;\s*\}\s*setSaving\(true\);/,
    );
    assert.match(form, /const payload = \{[^}]*\bquantityOrdered,\s*quantityDelivered,/);
    assert.doesNotMatch(form, /parseFloat|\|\|\s*1\b/);
  });

  test('both are marked as required, like the other required fields', () => {
    assert.match(form, /<Input label="Supplier Name \*"/);
    assert.match(form, /<Input label="Qty Ordered \*"/);
    assert.match(form, /<Input label="Qty Delivered \*"/);
  });
});

describe('a partial acceptance', () => {
  const detail = body('deliveries.tsx', 'DeliveryDetailView');

  test('an accepted quantity that cannot be read is not sent; its limits stay with the API', () => {
    assert.match(
      detail,
      /const typedAccepted = acceptance === 'partially_accepted' \? qtyAccepted\.trim\(\) : '';\s*const quantityAccepted = typedAccepted \? parseTypedNumber\(typedAccepted\) : null;\s*if \(typedAccepted && quantityAccepted === null\) \{\s*Alert\.alert\('Validation', refusedNumberMessage\(typedAccepted, '[^']+'\)\); return;\s*\}\s*setSaving\(true\);/,
    );
    assert.match(detail, /\{ acceptanceStatus: acceptance \}\),\s*quantityAccepted,\s*rejectionReason:/);
    assert.doesNotMatch(detail, /Number\(qtyAccepted|replace\(','/);
  });
});

describe('Inventory', () => {
  test('Record Usage: the quantity used, with its own messages as before', () => {
    const form = body('inventory.tsx', 'RecordUsageModal');
    assert.match(
      form,
      /const n = parseTypedNumber\(qty\);\s*if \(n === null \|\| n <= 0\) \{\s*setError\(refusedNumberMessage\(qty, 'Enter a quantity greater than 0\.'\)\);\s*return;\s*\}/,
    );
    assert.match(form, /if \(n > available\) \{\s*setError\(`Insufficient stock/);
    assert.doesNotMatch(form, /parseFloat/);
  });

  test('Set Low Stock Limit: the limit, with its own messages as before', () => {
    const form = body('inventory.tsx', 'SetThresholdModal');
    assert.match(
      form,
      /if \(input\.trim\(\)\.startsWith\('-'\)\) \{ setError\('Threshold must be 0 or greater\.'\); return; \}\s*const n = parseTypedNumber\(input\);\s*if \(n === null\) \{ setError\(refusedNumberMessage\(input, 'Enter a valid number\.'\)\); return; \}\s*setSaving\(true\);/,
    );
    assert.doesNotMatch(form, /parseFloat/);
  });
});
