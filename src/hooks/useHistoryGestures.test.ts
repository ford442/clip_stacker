import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installHistoryGestures } from './useHistoryGestures';
import { __resetEditorStoreForTests, editorActions, editorStore } from '../store/editorStore';
import { settingsStore } from '../store/settingsStore';
import { DEFAULT_FINISHING } from '../finishing/finishing';

function pointer(type: string, target: EventTarget, pointerId = 1) {
  const event = new Event(type, { bubbles: true }) as Event & { pointerId: number };
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  target.dispatchEvent(event);
}

function key(type: 'keydown' | 'keyup', code: string, repeat = false) {
  window.dispatchEvent(new KeyboardEvent(type, { key: code, code, repeat, bubbles: true }));
}

function nudgeGrain(amount: number) {
  const grade = settingsStore.getState().finishing;
  settingsStore.getState().setFinishing({ ...grade, grain: { ...grade.grain!, amount } });
}

describe('installHistoryGestures', () => {
  let uninstall: () => void;

  beforeEach(() => {
    settingsStore.setState({ finishing: DEFAULT_FINISHING });
    __resetEditorStoreForTests();
    uninstall = installHistoryGestures(window, editorActions);
  });

  afterEach(() => {
    uninstall();
    document.body.innerHTML = '';
  });

  const rows = () => editorStore.getState().historyRows();

  it('a pointer drag is one step', () => {
    const slider = document.body.appendChild(document.createElement('input'));
    slider.type = 'range';
    pointer('pointerdown', slider);
    for (let i = 1; i <= 10; i++) nudgeGrain(i / 10);
    pointer('pointerup', slider);
    nudgeGrain(0.05);
    expect(rows()).toHaveLength(2);
  });

  it('a held key is one step; separate presses are separate steps', () => {
    key('keydown', 'ArrowRight');
    nudgeGrain(0.1);
    key('keydown', 'ArrowRight', true);
    nudgeGrain(0.2);
    key('keyup', 'ArrowRight');
    key('keydown', 'ArrowRight');
    nudgeGrain(0.3);
    key('keyup', 'ArrowRight');
    expect(rows()).toHaveLength(2);
  });

  it('a modifier alone is not a gesture', () => {
    key('keydown', 'Shift');
    nudgeGrain(0.1);
    nudgeGrain(0.2);
    key('keyup', 'Shift');
    expect(rows()).toHaveLength(2);
  });

  it('typing in a focused text field is one step until it loses focus', () => {
    const input = document.body.appendChild(document.createElement('input'));
    input.type = 'text';
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    nudgeGrain(0.1);
    nudgeGrain(0.2);
    // Pressing elsewhere ends the field's step before the next gesture.
    pointer('pointerdown', document.body);
    nudgeGrain(0.3);
    pointer('pointerup', document.body);
    expect(rows()).toHaveLength(2);
  });

  it('a lost pointer-up does not leave a gesture open for good', () => {
    pointer('pointerdown', document.body);
    nudgeGrain(0.1);
    // No pointerup; the next press replaces the stale gesture.
    pointer('pointerdown', document.body);
    nudgeGrain(0.2);
    pointer('pointerup', document.body);
    expect(rows()).toHaveLength(2);
  });
});
