/**
 * The Invoices screen (app/(tabs)/invoices.tsx) shows what the API sends. An
 * invoice line is the database row (InvoiceLineItem in
 * packages/api/prisma/schema.prisma): its rate is `unitRate` and its total is
 * `amount`. The screen read `unitPrice` and `totalPrice`, which the API never
 * sends, and printed "KESNaN". The badge of a part-paid invoice read
 * "Partially_paid". The screen imports React Native, so it is checked in its
 * source. Run with `npm test` in packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const types = source('src/types/index.ts');
const screen = source('app/(tabs)/invoices.tsx');

describe('invoice lines', () => {
  test('the line item type has the names the API sends', () => {
    const fields = /export interface InvoiceLineItem \{([^}]*)\}/.exec(types)?.[1] ?? '';
    assert.deepEqual(
      [...fields.matchAll(/(\w+)\??:/g)].map((m) => m[1]),
      ['id', 'description', 'quantity', 'unitRate', 'amount'],
    );
  });

  test('a line shows its rate and its total, in the currency of the invoice', () => {
    assert.match(screen, /\{li\.quantity\} × \{formatCurrency\(li\.unitRate, invoice\.currency\)\}/);
    assert.match(screen, /styles\.lineItemTotal\}>\{formatCurrency\(li\.amount, invoice\.currency\)\}/);
  });

  test('nothing in the app reads unitPrice or totalPrice', () => {
    const files = ['app', 'src'].flatMap((dir) =>
      fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
        .filter((file) => /\.tsx?$/.test(file))
        .map((file) => `${dir}/${file.replaceAll('\\', '/')}`));
    assert.ok(files.length > 20);
    assert.deepEqual(files.filter((file) => /unitPrice|totalPrice/.test(source(file))), []);
  });
});

describe('the status badge', () => {
  test('the app knows every invoice status of the API', () => {
    const union = /export type InvoiceStatus\s*=\s*([^;]+);/.exec(types)?.[1] ?? '';
    assert.deepEqual(
      [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort(),
      ['approved', 'cancelled', 'disputed', 'draft', 'overdue', 'paid', 'partially_paid', 'submitted'],
    );
  });

  test('a part-paid invoice reads "Partially Paid", in amber', () => {
    assert.match(
      screen,
      /function statusLabel\(s: InvoiceStatus\): string \{\s*if \(s === 'partially_paid'\) return 'Partially Paid';/,
    );
    assert.match(screen, /const STATUS_VARIANT: [^;]*\bpartially_paid:\s*'warning'/);
  });

  test('the list and the detail both show that label and that colour', () => {
    const badges = screen.match(/<Badge [^>]*>/g) ?? [];
    assert.deepEqual(badges, Array(2).fill(
      '<Badge label={statusLabel(invoice.status)} variant={STATUS_VARIANT[invoice.status]} />',
    ));
  });
});
