/**
 * Makes one published correction in the installed React Native 0.88.1. Runs
 * after every install (postinstall in package.json).
 *
 * 0.88.1 never ends a touch whose view left the screen before the finger
 * lifted. The next tap is then lost or runs the previous button's action, and
 * on an iPhone the first tap after typing is ignored until the app restarts
 * (https://github.com/facebook/react-native/issues/59519). This is the change
 * that 0.88.2 ships for it (https://github.com/facebook/react-native/pull/60467).
 * It is JavaScript only, so the app's native code stays the one that was tested.
 *
 * With React Native 0.88.2 or later, delete this file and the postinstall line.
 * tests/lostTaps.test.ts stays: it checks whichever version is installed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const manifest = createRequire(import.meta.url).resolve('react-native/package.json');
const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
if (version !== '0.88.1') {
  throw new Error(`scripts/patch-react-native.mjs is for React Native 0.88.1, and ${version} is installed. From 0.88.2 on, delete the script and the postinstall line in package.json.`);
}

const changes = [
  // The renderer also passes on an event whose view is gone (dev, prod and profiling builds)…
  ...['dev', 'prod', 'profiling'].map((build) => ({
    file: `Libraries/Renderer/implementations/ReactFabric-${build}.js`,
    from: /null != eventTarget &&\s+(?=reactPrivateInterface\.dispatchNativeEvent\()/,
    to: '',
    done: /if \(_enableNativeEventTargetEventDispatching\)\s+reactPrivateInterface\.dispatchNativeEvent\(/,
  })),
  // …and the event code ends the touch, then stops: there is no view to send the event to.
  {
    file: 'src/private/renderer/events/dispatchNativeEvent.js',
    from: /(?<=try \{\s+)(?=\/\/ Normal EventTarget dispatch)/,
    to: 'if (target == null) {\n      return;\n    }\n    ',
    done: /processResponderEvent\(type, target, payload\);\s+try \{\s+if \(target == null\) \{\s+return;/,
  },
];

for (const { file, from, to, done } of changes) {
  const target = path.join(path.dirname(manifest), file);
  const source = fs.readFileSync(target, 'utf8');
  if (done.test(source)) continue;
  const patched = source.replace(from, to);
  if (!done.test(patched)) throw new Error(`Could not correct the touch handling in react-native/${file}.`);
  fs.writeFileSync(target, patched);
}
console.log(`react-native ${version}: the correction for lost taps is in place.`);
