/**
 * What leaves the server for an AI draft: contact details and identifiers are
 * removed from the notes (redact.ts) while every site quantity, money amount,
 * date, measurement and grid reference stays exactly as written, and clear
 * health or injury mentions are found in English and Swahili
 * (health-terms.ts). Pure functions: no database, no network. Synthetic text.
 */
import {
  REDACTED_ACCOUNT, REDACTED_EMAIL, REDACTED_ID, REDACTED_PAYMENT, REDACTED_PHONE, REDACTED_PIN,
  RedactionCounts, emptyRedactionCounts, redactForAi,
} from '../src/services/daily-report/extractor/redact';
import { findHealthTerms } from '../src/services/daily-report/extractor/health-terms';
import { healthTermsBlockingAi } from '../src/services/daily-report/extractor/pre-send';

const counted = (partial: Partial<RedactionCounts>): RedactionCounts => ({ ...emptyRedactionCounts(), ...partial });

describe('redactForAi: phone numbers', () => {
  it.each([
    '0712345678', '0712 345 678', '0712-345-678', '071 234 5678', '0712 345678',
    '0112 345 678', '0733 123 456', '020 234 5678',
    '+254712345678', '+254 712 345 678', '+254-712-345-678', '+254 (0)712 345 678', '00254712345678',
    '254712345678', '254 712 345 678',
    '+44 20 7946 0958', '+1 415 555 0100',
  ])('removes %s', (phone) => {
    const { text, counts } = redactForAi(`Call the foreman on ${phone} before 9.`);
    expect(text).toBe(`Call the foreman on ${REDACTED_PHONE} before 9.`);
    expect(counts).toEqual(counted({ phone: 1 }));
  });

  it('removes several numbers in one note', () => {
    const { text, counts } = redactForAi('Fundi Otieno 0722 111 222, driver 0733-444-555 (Mwangi Transporters).');
    expect(text).toBe(`Fundi Otieno ${REDACTED_PHONE}, driver ${REDACTED_PHONE} (Mwangi Transporters).`);
    expect(counts.phone).toBe(2);
  });
});

describe('redactForAi: e-mail addresses and KRA PINs', () => {
  it('removes e-mail addresses', () => {
    const { text, counts } = redactForAi('Send the LPO to stores.kamau@example.co.ke and copy qs@example.test.');
    expect(text).toBe(`Send the LPO to ${REDACTED_EMAIL} and copy ${REDACTED_EMAIL}.`);
    expect(counts).toEqual(counted({ email: 2 }));
  });

  it('removes KRA PINs: a letter, 9 digits, a letter', () => {
    const { text, counts } = redactForAi('Supplier PIN P051234567Z, subcontractor a123456789b, transporter B987654321K.');
    expect(text).toBe(`Supplier PIN ${REDACTED_PIN}, subcontractor ${REDACTED_PIN}, transporter ${REDACTED_PIN}.`);
    expect(counts).toEqual(counted({ pin: 3 }));
  });
});

describe('redactForAi: ID and passport numbers', () => {
  it.each([
    ['ID 12345678', `ID ${REDACTED_ID}`],
    ['ID No. 23456789', `ID No. ${REDACTED_ID}`],
    ['ID no 2345678', `ID no ${REDACTED_ID}`],
    ['I.D. 34567890', `I.D. ${REDACTED_ID}`],
    ['national ID: 45678901', `national ID: ${REDACTED_ID}`],
    ['ID card 3456789', `ID card ${REDACTED_ID}`],
    ['ID#12345678', `ID#${REDACTED_ID}`],
    ['passport AK1234567', `passport ${REDACTED_ID}`],
    ['Passport No. A1234567', `Passport No. ${REDACTED_ID}`],
    ['kitambulisho 56789012', `kitambulisho ${REDACTED_ID}`],
    ['kitambulisho namba 56789012', `kitambulisho namba ${REDACTED_ID}`],
    ['No. 12345678', `No. ${REDACTED_ID}`],
  ])('"%s" → "%s"', (note, expected) => {
    const { text, counts } = redactForAi(`Gate register: ${note}, signed in at 7.`);
    expect(text).toBe(`Gate register: ${expected}, signed in at 7.`);
    expect(counts).toEqual(counted({ idNumber: 1 }));
  });

  it('a phone number written after "No." is removed as a phone number', () => {
    expect(redactForAi('Tel No. 0712345678')).toEqual({ text: `Tel No. ${REDACTED_PHONE}`, counts: counted({ phone: 1 }) });
  });
});

describe('redactForAi: bank account numbers', () => {
  it.each([
    ['bank account 0123456789', `bank account ${REDACTED_ACCOUNT}`],
    ['account no. 1234 5678 9012', `account no. ${REDACTED_ACCOUNT}`],
    ['a/c 01-234-5678901', `a/c ${REDACTED_ACCOUNT}`],
    ['A/C No: 1100223344', `A/C No: ${REDACTED_ACCOUNT}`],
    ['acc 12345678', `acc ${REDACTED_ACCOUNT}`],
    ['akaunti 0099887766', `akaunti ${REDACTED_ACCOUNT}`],
  ])('"%s" → "%s"', (note, expected) => {
    const { text, counts } = redactForAi(`Pay the transporter to ${note} on Friday.`);
    expect(text).toBe(`Pay the transporter to ${expected} on Friday.`);
    expect(counts).toEqual(counted({ account: 1 }));
  });

  it('a short number after "account" stays: it is not an account number', () => {
    expect(redactForAi('account 12 bags short')).toEqual({ text: 'account 12 bags short', counts: counted({}) });
  });
});

describe('redactForAi: payment codes', () => {
  it('removes codes when M-Pesa or a payment is mentioned', () => {
    const { text, counts } = redactForAi('Paid the casuals by M-Pesa, code QFT1ABC2DE, ref RK45TY78, receipt 9081726354.');
    expect(text).toBe(`Paid the casuals by M-Pesa, code ${REDACTED_PAYMENT}, ref ${REDACTED_PAYMENT}, receipt ${REDACTED_PAYMENT}.`);
    expect(counts).toEqual(counted({ paymentRef: 3 }));
  });

  it('removes a bare M-Pesa style code', () => {
    expect(redactForAi('Mpesa QFT1ABC2DE confirmed for transport').text).toBe(`Mpesa ${REDACTED_PAYMENT} confirmed for transport`);
  });

  it('leaves codes alone when no payment is mentioned', () => {
    const note = 'Batch QFT1ABC2DE of tiles; ref RK45TY78 on the delivery note.';
    expect(redactForAi(note)).toEqual({ text: note, counts: counted({}) });
  });
});

describe('redactForAi: site quantities stay intact (negative controls)', () => {
  const KEEP = [
    'poured 12 m3',
    'KES 1,250,000',
    'grid B12',
    'Paid KES 1,250,000 for 12 m3 of C30 at grid B12 on 14/12/2026',
    'paid KES 1250000 for 10 lorries',
    '12 m3 of C25 concrete poured on gridlines 01 02 03',
    '450 bags of cement, 2,500 blocks and 1 500 000 litres',
    'KES 25,000 advance (not for the report)',
    '0.5 hours lost, 3.75 tonnes of Y12 and 40 pcs of A142 mesh',
    'Report for 2026-12-17 and 17/12/2026, work from 07:30 to 1730hrs',
    'Plot 0045 block 12, level 2, 254 bags of lime',
    'BRC A142, DPC 1000 gauge, R8 links @ 200 c/c, 30 MPa',
    'Delivery note 123456789 and LPO 98765',
    'LPO No. 4521 and invoice 20261214',
    'No injuries. No. of bags 12',
    'Ref 2026 meeting at 10:30, payment for 45 bags',
    '+5 degrees overnight, ±2 mm tolerance, 20+ casuals',
  ];
  it.each(KEEP)('leaves "%s" unchanged', (note) => {
    expect(redactForAi(note)).toEqual({ text: note, counts: counted({}) });
  });

  it('keeps every number around a removed identifier', () => {
    const { text } = redactForAi('8 fundis, 12 m3 poured, call 0712 345 678, ID 23456789, 450 bags delivered by 2 lorries');
    expect(text).toBe(`8 fundis, 12 m3 poured, call ${REDACTED_PHONE}, ID ${REDACTED_ID}, 450 bags delivered by 2 lorries`);
  });
});

describe('findHealthTerms', () => {
  it.each([
    ['One casual injured his hand on the mixer', ['injured his hand']],
    ['Mason fell ill, taken to hospital by ambulance', ['fell ill', 'hospital', 'ambulance']],
    ['first aid given for a cut finger', ['first aid', 'cut finger']],
    ['Steel fixer cut his finger, blood on the bar', ['cut his finger', 'blood']],
    ['Watchman has malaria, off for 3 days', ['malaria']],
    ['A worker fainted in the heat', ['fainted']],
    ['Fundi Juma aliumia mguu, alipelekwa hospitali', ['aliumia', 'hospitali']],
    ['Kibarua alijeruhiwa na majeraha madogo', ['alijeruhiwa', 'majeraha']],
    ['Msimamizi anaugua homa', ['anaugua', 'homa']],
    ['Mgonjwa alienda zahanati', ['mgonjwa', 'zahanati']],
    ['Alizimia, huduma ya kwanza ikatolewa', ['alizimia', 'huduma ya kwanza']],
    ['Fundi amevunjika mguu', ['amevunjika mguu']],
    ['Jamaa alienda hosi', ['hosi']],
    ['Mlinzi alifariki', ['alifariki']],
  ])('"%s" → %j', (notes, terms) => {
    expect(findHealthTerms(notes)).toEqual(terms);
  });

  it.each([
    'Bleeding of concrete on the slab edge, dead load checked',
    'Cable wound on the drum; cut the rebar to 6 m; burn the offcuts? no',
    'Tutatumia ballast ya Kitengela, wamejenga ukuta',
    'Delivery from Homa Bay; materials at the Hospital Road junction',
    'No injuries today. Nobody was hurt. Zero lost time injuries.',
    'Hakuna majeraha. Hakuna aliyeumia.',
    'No accidents or injuries reported',
  ])('does not flag "%s"', (notes) => {
    expect(findHealthTerms(notes)).toEqual([]);
  });

  it('ignores words that are part of the project or site name, as whole words only', () => {
    expect(findHealthTerms('Plastering at the clinic block', ['Lakeside Clinic', 'Main Block'])).toEqual([]);
    expect(findHealthTerms('Worker hurt at Hurtwood', ['Hurtwood Estate'])).toEqual(['hurt']);
  });

  it('returns at most five terms', () => {
    expect(findHealthTerms('injured, hospital, ambulance, malaria, fever, cholera, typhoid')).toHaveLength(5);
  });

  it('only blocks AI drafting while SENSITIVE_DATA_FIELDS is disabled', () => {
    expect(healthTermsBlockingAi('A fundi was injured', ['Ridge', 'A'], false)).toEqual(['injured']);
    expect(healthTermsBlockingAi('A fundi was injured', ['Ridge', 'A'], true)).toEqual([]);
    expect(healthTermsBlockingAi('Plastering the clinic wing', ['Lakeside Clinic', 'Wing B'], false)).toEqual([]);
  });
});
