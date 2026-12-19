/**
 * Runs the installed React Native in Node for the touch tests: its production
 * renderer, its touch code and its components, with the app's own components on
 * top. Only the native side is a stand-in. It keeps the tree React commits and
 * sends touches to the view under the finger. Like the real one
 * (UIManagerBinding::dispatchEventToJS), it reports an event without a target
 * once that view has left the screen.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const REACT_NATIVE = path.dirname(require.resolve('react-native/package.json'));
const babel = require('@babel/core');

// ─── Loading ──────────────────────────────────────────────────────────────────
// React Native ships Flow and the app is TSX, so both go through the preset
// that the app bundle uses. The renderers are plain JavaScript already.

const PLAIN = path.join(REACT_NATIVE, 'Libraries', 'Renderer', 'implementations');
/** Installs a phone's timers and console. Node has its own, so it is left out. */
const SETUP_ENV = path.join(REACT_NATIVE, 'src', 'setup-env.js');
const EXTENSIONS = ['.ios.js', '.native.js', '.js', '.tsx', '.ts'];
const compiled = new Map<string, string>();

const inside = (folder: string, file: string) => file.startsWith(folder + path.sep);
const isPhoneCode = (file: string) => inside(REACT_NATIVE, file) || inside(path.join(ROOT, 'src'), file);

function compile(file: string): string {
  let code = compiled.get(file);
  if (code === undefined) {
    code = babel.transformFileSync(file, {
      babelrc: false,
      configFile: false,
      compact: false,
      presets: [require.resolve('babel-preset-expo')],
      caller: { name: 'metro', platform: 'ios', engine: 'hermes' },
    }).code as string;
    compiled.set(file, code);
  }
  return code;
}

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : '';
    if (specifier.startsWith('.') && isPhoneCode(parent)) {
      const base = path.resolve(path.dirname(parent), specifier);
      const file = EXTENSIONS.map((ext) => base + ext).find((f) => fs.existsSync(f));
      if (file) return { url: pathToFileURL(file).href, format: 'commonjs', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const file = url.startsWith('file:') ? fileURLToPath(url) : '';
    if (file === SETUP_ENV) return { format: 'commonjs', source: '', shortCircuit: true };
    if (!isPhoneCode(file) || inside(PLAIN, file) || file.endsWith('.json')) return next(url, context);
    return { format: 'commonjs', source: compile(file), shortCircuit: true };
  },
});

// ─── The native side ──────────────────────────────────────────────────────────

interface Family { tag: number; handle: unknown }
interface Node { family: Family; props: Record<string, unknown>; children: Node[] }
export interface Touch { family: Family; id: number }

const textOf = (n: Node): string => String(n.props.text ?? '') + n.children.map(textOf).join('');
const everyNode = (n: Node): Node[] => [n, ...n.children.flatMap(everyNode)];
const SCREEN = { width: 402, height: 874, scale: 3, fontScale: 1 };
const CONSTANTS = { Dimensions: { window: SCREEN, screen: SCREEN }, reactNativeVersion: { major: 0, minor: 88, patch: 1 } };
/** Any native module the components ask for: it knows the screen size, and its methods do nothing. */
const quietModule = new Proxy({}, { get: (_target, name) => () => (name === 'getConstants' ? CONSTANTS : undefined) });

function nativeSide() {
  const root: Node = { family: { tag: 1, handle: null }, props: {}, children: [] };
  let send: (handle: unknown, type: string, payload: object) => void = () => {};

  const pathTo = (family: Family, node: Node = root): Node[] | null => {
    if (node.family === family) return [node];
    for (const child of node.children) {
      const rest = pathTo(family, child);
      if (rest) return [node, ...rest];
    }
    return null;
  };
  const copy = (n: Node, props: object, children: Node[]): Node => ({ family: n.family, props: { ...n.props, ...props }, children });

  const uiManager = {
    createNode: (tag: number, _name: string, _root: number, props: object, handle: unknown): Node => ({ family: { tag, handle }, props: { ...props }, children: [] }),
    cloneNodeWithNewChildren: (n: Node) => copy(n, {}, []),
    cloneNodeWithNewProps: (n: Node, props: object) => copy(n, props, [...n.children]),
    cloneNodeWithNewChildrenAndProps: (n: Node, props: object) => copy(n, props, []),
    createChildSet: (): Node[] => [],
    appendChild: (parent: Node, child: Node) => { parent.children.push(child); return parent; },
    appendChildToSet: (set: Node[], child: Node) => { set.push(child); },
    completeRoot: (_root: number, set: Node[]) => { root.children = set; },
    registerEventHandler: (handler: typeof send) => { send = handler; },
    setIsJSResponder: () => {},
    unstable_DefaultEventPriority: 32,
    unstable_DiscreteEventPriority: 2,
    unstable_ContinuousEventPriority: 8,
    unstable_IdleEventPriority: 268435456,
    unstable_getCurrentEventPriority: () => 2,
  };
  const dom = {
    linkRootNode: (_tag: number, handle: unknown) => { root.family.handle = handle; return root; },
    getParentNode: (n: Node) => pathTo(n.family)?.at(-2)?.family.handle ?? null,
    compareDocumentPosition: (a: Node, b: Node) => (pathTo(b.family)?.some((n) => n.family === a.family) ? 16 : 1),
    /** The button's area; every touch in the tests is inside it. */
    measure: (_n: Node, done: (...box: number[]) => void) => done(0, 0, 360, 48, 0, 0),
  };
  return {
    root, uiManager, dom,
    emit: (family: Family, type: string, payload: object) =>
      send(pathTo(family) ? family.handle : null, type, { target: family.tag, ...payload }),
  };
}

// ─── The phone ────────────────────────────────────────────────────────────────

/** A freshly started app: React Native's touch state starts clean. */
export function startPhone() {
  for (const file of Object.keys(require.cache)) delete require.cache[file];
  const native = nativeSide();
  process.env.NODE_ENV = 'production';
  Object.assign(globalThis, {
    __DEV__: false,
    RN$Bridgeless: true,
    window: globalThis,
    nativeFabricUIManager: native.uiManager,
    nativeModuleProxy: {},
    __turboModuleProxy: (name: string) => (name === 'NativeDOMCxx' ? native.dom : quietModule),
    requestAnimationFrame: (run: (t: number) => void) => setTimeout(() => run(performance.now()), 0),
    cancelAnimationFrame: clearTimeout,
  });

  const React = require('react');
  const renderer = require('react-native/Libraries/Renderer/shims/ReactFabric.js').default;
  let touches = 0;
  let clock = 0;

  /** Lets React finish the work an event started. */
  const settle = () => new Promise<void>((done) => { setTimeout(done, 5); });
  const touch = (t: Touch, type: string, down: boolean) => {
    clock += 60;
    const point = { target: t.family.tag, identifier: t.id, pageX: 20, pageY: 20, locationX: 5, locationY: 5, timestamp: clock };
    native.emit(t.family, type, { ...point, touches: down ? [point] : [], changedTouches: [point] });
    return settle();
  };

  const phone = {
    React,
    ReactNative: require('react-native'),
    /** One of the app's own modules, e.g. `src/components/Button.tsx`. */
    app: (file: string) => require(path.join(ROOT, file)),
    show: (element: unknown) => { renderer.render(element, 1, null, true); return settle(); },
    settle,
    /** A finger on the view that draws exactly this text. */
    async fingerDown(text: string): Promise<Touch> {
      const view = everyNode(native.root).filter((n) => n !== native.root && !('text' in n.props) && textOf(n) === text).at(-1);
      if (!view) throw new Error(`Nothing on the screen reads "${text}"`);
      const t = { family: view.family, id: ++touches };
      await touch(t, 'topTouchStart', true);
      return t;
    },
    fingerUp: (t: Touch) => touch(t, 'topTouchEnd', false),
    async tap(text: string) { await phone.fingerUp(await phone.fingerDown(text)); },
    /** What an iPhone reports while the user types in the field with this testID. */
    async type(testID: string, text: string) {
      const field = everyNode(native.root).find((n) => n.props.testID === testID);
      if (!field) throw new Error(`No field "${testID}" on the screen`);
      native.emit(field.family, 'topFocus', {});
      native.emit(field.family, 'topChange', { text, eventCount: 1 });
      native.emit(field.family, 'topSelectionChange', { selection: { start: text.length, end: text.length } });
      await settle();
    },
  };
  return phone;
}
