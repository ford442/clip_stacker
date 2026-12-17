import { useEffect } from 'react';
import { editorActions } from '../store/editorStore';

/**
 * Undo coalescing by gesture, for the whole app (`history/patchHistory.ts`).
 * Everything recorded between a pointer-down and its pointer-up is one step,
 * so a slider drag, a trim drag or a fader move undoes in one go without the
 * component knowing. So is a held key (arrow-key nudges while it repeats) and
 * the time a text field has focus (typing a title is one step, not one per
 * key). Modifier keys alone are not gestures, or a Shift-click series would
 * fold into one step.
 *
 * A gesture records nothing by itself: a click that edits nothing adds no
 * step. The listeners are capture-phase so a gesture is open before the
 * handler that edits runs.
 */

interface GestureActions {
  beginHistoryGesture: () => number;
  endHistoryGesture: (token: number) => void;
}

const TEXT_INPUT_TYPES = new Set(['text', 'number', 'search', 'url', 'email', 'tel', 'password']);
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'OS']);

function textField(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return target;
  if (target instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(target.type)) return target;
  return null;
}

/** Install the listeners on `scope`; returns the uninstall function. */
export function installHistoryGestures(scope: Window, actions: GestureActions): () => void {
  const pointers = new Map<number, number>();
  const keys = new Map<string, number>();
  let field: { element: HTMLElement; token: number } | null = null;

  const endField = () => {
    if (!field) return;
    actions.endHistoryGesture(field.token);
    field = null;
  };
  const endAll = () => {
    for (const token of pointers.values()) actions.endHistoryGesture(token);
    for (const token of keys.values()) actions.endHistoryGesture(token);
    pointers.clear();
    keys.clear();
    endField();
  };

  const onPointerDown = (event: PointerEvent) => {
    // Pressing anywhere outside the focused field ends that field's step first.
    if (field && !(event.target instanceof Node && field.element.contains(event.target))) endField();
    // A pointer-up that never arrived (released outside the window) must not
    // leave a gesture open for good.
    const stale = pointers.get(event.pointerId);
    if (stale !== undefined) actions.endHistoryGesture(stale);
    pointers.set(event.pointerId, actions.beginHistoryGesture());
  };
  const onPointerEnd = (event: PointerEvent) => {
    const token = pointers.get(event.pointerId);
    if (token === undefined) return;
    pointers.delete(event.pointerId);
    actions.endHistoryGesture(token);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.repeat || MODIFIER_KEYS.has(event.key) || keys.has(event.code)) return;
    keys.set(event.code, actions.beginHistoryGesture());
  };
  const onKeyUp = (event: KeyboardEvent) => {
    const token = keys.get(event.code);
    if (token === undefined) return;
    keys.delete(event.code);
    actions.endHistoryGesture(token);
  };
  const onFocusIn = (event: FocusEvent) => {
    const element = textField(event.target);
    if (!element || field?.element === element) return;
    endField();
    field = { element, token: actions.beginHistoryGesture() };
  };
  const onFocusOut = (event: FocusEvent) => {
    if (field && event.target === field.element) endField();
  };
  const onVisibility = () => {
    if (scope.document.visibilityState === 'hidden') endAll();
  };

  const capture = { capture: true } as const;
  scope.addEventListener('pointerdown', onPointerDown, capture);
  scope.addEventListener('pointerup', onPointerEnd, capture);
  scope.addEventListener('pointercancel', onPointerEnd, capture);
  scope.addEventListener('keydown', onKeyDown, capture);
  scope.addEventListener('keyup', onKeyUp, capture);
  scope.addEventListener('focusin', onFocusIn, capture);
  scope.addEventListener('focusout', onFocusOut, capture);
  scope.addEventListener('blur', endAll);
  scope.document.addEventListener('visibilitychange', onVisibility);
  return () => {
    endAll();
    scope.removeEventListener('pointerdown', onPointerDown, capture);
    scope.removeEventListener('pointerup', onPointerEnd, capture);
    scope.removeEventListener('pointercancel', onPointerEnd, capture);
    scope.removeEventListener('keydown', onKeyDown, capture);
    scope.removeEventListener('keyup', onKeyUp, capture);
    scope.removeEventListener('focusin', onFocusIn, capture);
    scope.removeEventListener('focusout', onFocusOut, capture);
    scope.removeEventListener('blur', endAll);
    scope.document.removeEventListener('visibilitychange', onVisibility);
  };
}

/** Mount once, at the app root. */
export function useHistoryGestures(): void {
  useEffect(() => installHistoryGestures(window, editorActions), []);
}
