/**
 * Safe-area padding for the full-screen form modals (top and bottom) and
 * Profile's project and site pickers (bottom), without React Native imports
 * so the Node tests (tests/modalInsets.test.ts) can run it.
 * src/hooks/useAppBarInset.ts supplies the platform and the insets.
 *
 * On Android a React Native Modal is drawn edge to edge: it starts under the
 * status bar and ends under the navigation bar. Without the bottom inset, the
 * last button of a form, or the last row of a bottom sheet, can sit behind
 * the navigation bar, and a tap on it reaches Back or Home instead. On iOS
 * nothing is added: the form modals are page sheets that already start below
 * the status bar, and the screens keep their iOS layout.
 */

export function modalTopInset(os: string, insets: { top: number }): { paddingTop: number } {
  return { paddingTop: os === 'android' ? insets.top : 0 };
}

export function modalBottomInset(os: string, insets: { bottom: number }): { paddingBottom: number } {
  return { paddingBottom: os === 'android' ? insets.bottom : 0 };
}
