/**
 * A tap counts even when the view under the finger leaves the screen before
 * the finger lifts: a label that turns into a spinner, a form that closes.
 * React Native 0.88.1 never ended such a touch. The next tap then did nothing
 * or ran the previous button's action, and on an iPhone the first tap after
 * typing was ignored until the app was restarted
 * (https://github.com/facebook/react-native/issues/59519).
 * scripts/patch-react-native.mjs adds the correction that 0.88.2 ships. These
 * tests run the installed React Native and the app's own button
 * (touch.harness.ts). Run with `npm test` in packages/mobile.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startPhone } from './touch.harness.ts';

/** A screen with a closable form (a field and a save button) above another button. */
async function openScreen() {
  const phone = startPhone();
  const { React, ReactNative: { View, TextInput } } = phone;
  const { Button } = phone.app('src/components/Button.tsx');
  const h = React.createElement;
  const ran: string[] = [];
  let setScreen: (change: { saving?: boolean; formOpen?: boolean }) => void = () => {};

  function Screen() {
    const [{ saving, formOpen }, set] = React.useState({ saving: false, formOpen: true });
    setScreen = (change) => set((old: object) => ({ ...old, ...change }));
    const button = (title: string, loading = false) => h(Button, { title, loading, onPress: () => ran.push(title) });
    return h(View, null,
      formOpen && h(View, null, h(TextInput, { testID: 'hours' }), button('Create Entry', saving)),
      button('Labour'));
  }

  await phone.show(h(Screen));
  return {
    ...phone,
    /** The actions that ran since the last call. */
    ran: () => ran.splice(0),
    change: (to: { saving?: boolean; formOpen?: boolean }) => { setScreen(to); return phone.settle(); },
  };
}

describe('a touch whose view leaves the screen before the finger lifts', () => {
  test('ordinary taps run their own button once', async () => {
    const screen = await openScreen();
    await screen.tap('Create Entry');
    await screen.tap('Labour');
    assert.deepEqual(screen.ran(), ['Create Entry', 'Labour']);
  });

  test('the label turns into the spinner: the button still runs, and the next tap runs its own button', async () => {
    const screen = await openScreen();
    const finger = await screen.fingerDown('Create Entry');
    await screen.change({ saving: true });
    await screen.fingerUp(finger);
    assert.deepEqual(screen.ran(), ['Create Entry']);
    await screen.tap('Labour');
    assert.deepEqual(screen.ran(), ['Labour']);
  });

  test('the form closes: its button does not run, and the next tap is not lost', async () => {
    const screen = await openScreen();
    const finger = await screen.fingerDown('Create Entry');
    await screen.change({ formOpen: false });
    await screen.fingerUp(finger);
    assert.deepEqual(screen.ran(), []);
    await screen.tap('Labour');
    assert.deepEqual(screen.ran(), ['Labour']);
  });

  test('afterwards the first tap after typing still works', async () => {
    const screen = await openScreen();
    const finger = await screen.fingerDown('Create Entry');
    await screen.change({ formOpen: false });
    await screen.fingerUp(finger);
    await screen.tap('Labour');
    await screen.change({ formOpen: true });
    screen.ran();
    for (const hours of ['8', '9']) {
      await screen.type('hours', hours);
      await screen.tap('Create Entry');
      assert.deepEqual(screen.ran(), ['Create Entry'], `first tap after typing ${hours}`);
    }
  });
});
