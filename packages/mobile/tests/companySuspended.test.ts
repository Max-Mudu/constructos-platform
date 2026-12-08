/**
 * A suspended company (the API answers 403 COMPANY_SUSPENDED): what the
 * sign-in screen says, and that live updates stop on that answer only, until
 * the app returns to the foreground (src/utils/companySuspended.ts, used by
 * app/login.tsx and src/providers/SSEProvider.tsx). The offline queue's
 * handling is tested in offlineQueue.test.ts. Run with `npm test` in
 * packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPANY_SUSPENDED_MESSAGE, isCompanySuspendedError, liveUpdateRetry, signInFailureMessage,
} from '../src/utils/companySuspended.ts';
import { COMPANY_SUSPENDED_TEXT } from '../src/utils/offlineQueueCore.ts';

/** The expected wording, spelled out here rather than read from the code. */
const MESSAGE = "Your company's access is suspended. Contact your company administrator or ConstructOS support.";
const SERVER_TEXT = 'This company account is suspended. Please contact support.';

function httpError(status: number, data: unknown): unknown {
  return { isAxiosError: true, message: `Request failed with status code ${status}`, response: { status, data } };
}
const suspended = httpError(403, { error: SERVER_TEXT, code: 'COMPANY_SUSPENDED' });

describe('sign-in message', () => {
  test('the message is the expected wording, and the offline queue uses the same text', () => {
    assert.equal(COMPANY_SUSPENDED_MESSAGE, MESSAGE);
    assert.equal(COMPANY_SUSPENDED_TEXT, MESSAGE);
  });

  test('a sign-in refused with COMPANY_SUSPENDED shows the message, not the server\'s text', () => {
    assert.equal(signInFailureMessage(suspended, null, null), MESSAGE);
    assert.equal(signInFailureMessage(suspended, null, 'http://10.0.2.2:3001/api/v1'), MESSAGE);
  });

  test('other failures are shown as before', () => {
    assert.equal(signInFailureMessage(httpError(401, { error: 'Invalid email or password', code: 'UNAUTHORIZED' }), null, null),
      'Invalid email or password');
    assert.equal(signInFailureMessage(httpError(403, { error: 'Not allowed', code: 'FORBIDDEN' }), null, null), 'Not allowed');
    assert.equal(signInFailureMessage(httpError(500, {}), null, null), 'Login failed. Please check your credentials.');
    assert.equal(signInFailureMessage({ isAxiosError: true, code: 'ERR_NETWORK', message: 'Network Error' }, null, null),
      'Cannot reach the server. Check your connection and try again.');
    assert.equal(signInFailureMessage(new Error('x'), null, 'http://10.0.2.2:3001/api/v1'),
      'Cannot reach the server. Check your connection and try again.\n\nAPI: http://10.0.2.2:3001/api/v1');
    assert.equal(signInFailureMessage(suspended, 'This build has no server address configured', null),
      'This build has no server address configured');
  });

  test('only a 403 with the COMPANY_SUSPENDED code counts as a suspension', () => {
    assert.equal(isCompanySuspendedError(suspended), true);
    assert.equal(isCompanySuspendedError(httpError(401, { code: 'COMPANY_SUSPENDED' })), false);
    assert.equal(isCompanySuspendedError(httpError(403, { code: 'FORBIDDEN' })), false);
    assert.equal(isCompanySuspendedError(httpError(403, 'COMPANY_SUSPENDED')), false);
    assert.equal(isCompanySuspendedError(null), false);
    assert.equal(isCompanySuspendedError(new Error('COMPANY_SUSPENDED')), false);
  });
});

describe('live updates after a failed connection', () => {
  const answerText = (body: unknown) => JSON.stringify(body);

  test('403 COMPANY_SUSPENDED stops reconnecting until the app returns to the foreground', () => {
    assert.equal(liveUpdateRetry(403, answerText({ error: SERVER_TEXT, code: 'COMPANY_SUSPENDED' })), 'stop_until_foreground');
    // The answer text may arrive cut short.
    assert.equal(liveUpdateRetry(403, '{"code":"COMPANY_SUSPENDED","err'), 'stop_until_foreground');
  });

  test('any other 403 reconnects with back-off', () => {
    assert.equal(liveUpdateRetry(403, answerText({ error: 'Not allowed', code: 'FORBIDDEN' })), 'retry');
    assert.equal(liveUpdateRetry(403, ''), 'retry');
    assert.equal(liveUpdateRetry(403, null), 'retry');
    assert.equal(liveUpdateRetry(403), 'retry');
    assert.equal(liveUpdateRetry(403, 'COMPANY_SUSPENDED'), 'retry');
    assert.equal(liveUpdateRetry(401, answerText({ code: 'COMPANY_SUSPENDED' })), 'refresh_then_retry');
  });

  test('404 (live updates switched off) stops until the next sign-in', () => {
    assert.equal(liveUpdateRetry(404), 'stop');
    assert.equal(liveUpdateRetry(404, answerText({ code: 'SSE_DISABLED' })), 'stop');
  });

  test('401 refreshes the session and then reconnects', () => {
    assert.equal(liveUpdateRetry(401), 'refresh_then_retry');
  });

  test('no answer, a server error or a dropped stream reconnects with back-off', () => {
    for (const status of [0, 500, 502, 503, 200]) assert.equal(liveUpdateRetry(status), 'retry');
  });
});
