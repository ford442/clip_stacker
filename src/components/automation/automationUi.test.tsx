import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { LaneFxDialog } from '../audio/BusFxDialog';
import { BusAutomationLane } from './BusAutomationLane';
import { GraphEditor } from './GraphEditor';
import { FinishingAutomationPanel } from './FinishingAutomationPanel';
import { editorStore, __resetEditorStoreForTests } from '../../store/editorStore';
import { playbackStore, __resetPlaybackStoreForTests } from '../../store/playbackStore';
import { settingsStore } from '../../store/settingsStore';
import { automationViewStore } from '../../store/automationViewStore';
import { __resetUiStoreForTests, uiStore } from '../../store/uiStore';
import { createBusEffect } from '../../audio/audioBus';
import { DEFAULT_FINISHING } from '../../finishing/finishing';
import { automationKey } from '../../automation/params';
import type { Keyframe } from '../../automation/curve';
import { MAIN_VIDEO_TRACK_ID } from '../../timeline/trackModel';

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function render(node: React.ReactNode) {
  act(() => root.render(node));
}

function byLabel<T extends Element>(label: string, scope: ParentNode = document.body): T {
  const el = scope.querySelector<T>(`[aria-label="${label}"]`);
  if (!el) throw new Error(`nothing labelled "${label}"`);
  return el;
}

function setValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

function pointer(el: Element, type: string, x: number, y: number, extra: PointerEventInit = {}) {
  act(() => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1, ...extra }));
  });
}

function withCompressor(keys?: Keyframe[]) {
  const comp = createBusEffect('compressor');
  editorStore.getState().setTrackAudioFx(MAIN_VIDEO_TRACK_ID, [comp]);
  if (keys) {
    editorStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === MAIN_VIDEO_TRACK_ID ? { ...t, automation: { [automationKey('bus.compressor.thresholdDb', comp.id)]: keys } } : t,
      ),
    }));
  }
  return comp;
}

const laneKeys = (effectId: string, param = 'bus.compressor.thresholdDb') =>
  editorStore.getState().tracks.find((t) => t.id === MAIN_VIDEO_TRACK_ID)?.automation?.[automationKey(param, effectId)];

beforeEach(() => {
  __resetEditorStoreForTests();
  __resetPlaybackStoreForTests();
  __resetUiStoreForTests();
  settingsStore.setState({ finishing: structuredClone(DEFAULT_FINISHING) });
  automationViewStore.setState({ lanes: {}, modes: {}, graph: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('bus FX keyframe toggles', () => {
  it('◇ keys the field at the playhead; edits then set that key; ◆ on the key removes it', () => {
    const comp = withCompressor();
    act(() => playbackStore.getState().setPlayheadTime(2));
    render(<LaneFxDialog trackId={MAIN_VIDEO_TRACK_ID} onClose={() => undefined} />);
    const depth = editorStore.getState().undoDepth;
    const toggle = byLabel<HTMLButtonElement>('Threshold (dB) keyframe');
    act(() => toggle.click());
    expect(laneKeys(comp.id)).toEqual([{ t: 2, value: comp.kind === 'compressor' ? comp.thresholdDb : 0 }]);
    expect(editorStore.getState().undoDepth).toBe(depth + 1);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    const field = toggle.parentElement!.querySelector<HTMLInputElement>('input[type="number"]')!;
    setValue(field, '-12');
    expect(laneKeys(comp.id)).toEqual([{ t: 2, value: -12 }]);
    // The static setting underneath is untouched.
    const lane = editorStore.getState().tracks.find((t) => t.id === MAIN_VIDEO_TRACK_ID)!;
    expect(lane.audioFx?.[0]).toMatchObject({ thresholdDb: comp.kind === 'compressor' ? comp.thresholdDb : 0 });

    act(() => toggle.click());
    expect(laneKeys(comp.id)).toBeUndefined();
  });
});

describe('BusAutomationLane', () => {
  it('shows the keyed parameter, adds a key on double-click and sets the mode', () => {
    const comp = withCompressor([
      { t: 0, value: -30 },
      { t: 2, value: -10 },
    ]);
    uiStore.setState({ snapEnabled: false });
    render(<BusAutomationLane trackId={MAIN_VIDEO_TRACK_ID} laneKey="" contentWidth={1000} pixelsPerSecond={100} />);
    const picker = byLabel<HTMLSelectElement>('Video 1 automated parameter');
    expect(picker.value).toBe(automationKey('bus.compressor.thresholdDb', comp.id));
    const svg = container.querySelector('svg.timeline-automation-svg')!;
    expect(svg.getAttribute('aria-label')).toContain('2 keys');

    act(() => {
      svg.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 300, clientY: 32 }));
    });
    const keys = laneKeys(comp.id)!;
    expect(keys.map((k) => k.t)).toEqual([0, 2, 3]);

    setValue(byLabel<HTMLSelectElement>('Video 1 automation mode'), 'latch');
    expect(automationViewStore.getState().modes[MAIN_VIDEO_TRACK_ID]).toBe('latch');

    // Stopped, the fader sets the key at the playhead.
    act(() => playbackStore.getState().setPlayheadTime(2));
    setValue(byLabel<HTMLInputElement>('Compressor 1 · Threshold fader'), '-20');
    expect(laneKeys(comp.id)!.find((k) => k.t === 2)?.value).toBe(-20);

    // Double-clicking a key removes it.
    const key = container.querySelector('circle[data-key="2"]')!;
    act(() => {
      key.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(laneKeys(comp.id)!.map((k) => k.t)).toEqual([0, 2]);
  });

  it('says so when the bus has nothing to automate', () => {
    render(<BusAutomationLane trackId={MAIN_VIDEO_TRACK_ID} laneKey="" contentWidth={500} pixelsPerSecond={50} />);
    expect(container.textContent).toContain('No bus FX to automate');
  });
});

describe('GraphEditor', () => {
  it('box-selects, applies hold as one undo step, and deletes', () => {
    const comp = withCompressor([
      { t: 0, value: -30 },
      { t: 2, value: -10 },
      { t: 4, value: -20 },
    ]);
    render(<GraphEditor focus={null} onClose={() => undefined} />);
    const plot = document.body.querySelector<HTMLDivElement>('.graph-editor-plot')!;
    expect(document.body.textContent).toContain('Video 1 · Compressor 1 · Threshold');
    pointer(plot, 'pointerdown', 0, 0);
    pointer(plot, 'pointermove', 760, 300);
    pointer(plot, 'pointerup', 760, 300);
    expect(plot.getAttribute('aria-label')).toContain('3 keys selected');

    const depth = editorStore.getState().undoDepth;
    const hold = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Hold')!;
    act(() => hold.click());
    expect(laneKeys(comp.id)!.every((k) => k.interp === 'hold')).toBe(true);
    expect(editorStore.getState().undoDepth).toBe(depth + 1);

    act(() => {
      plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(laneKeys(comp.id)).toBeUndefined();
  });

  it('opens on a focused lane before it has keys and adds one on double-click', () => {
    const comp = withCompressor();
    render(
      <GraphEditor focus={{ paramId: 'bus.compressor.ratio', target: { trackId: MAIN_VIDEO_TRACK_ID, effectId: comp.id } }} onClose={() => undefined} />,
    );
    const plot = document.body.querySelector<HTMLDivElement>('.graph-editor-plot')!;
    act(() => {
      plot.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 380, clientY: 150 }));
    });
    expect(laneKeys(comp.id, 'bus.compressor.ratio')).toHaveLength(1);
  });

  it('explains itself when nothing is automated', () => {
    render(<GraphEditor focus={null} onClose={() => undefined} />);
    expect(document.body.textContent).toContain('Nothing is automated yet');
  });
});

describe('FinishingAutomationPanel', () => {
  it('keys a finishing parameter from the registry at the playhead', () => {
    act(() => playbackStore.getState().setPlayheadTime(1.5));
    render(<FinishingAutomationPanel settings={settingsStore.getState().finishing} />);
    setValue(byLabel<HTMLSelectElement>('Finishing parameter to automate'), 'finishing.bloom.amount');
    act(() => byLabel<HTMLButtonElement>('Amount keyframe').click());
    const automation = settingsStore.getState().finishing.automation;
    expect(automation?.['finishing.bloom.amount']).toEqual([{ t: 1.5, value: DEFAULT_FINISHING.bloom?.amount ?? 0 }]);
  });
});
