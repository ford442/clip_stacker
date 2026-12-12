import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import type { AutomationMode } from '../automation/recording';
import type { LaneFocus } from '../automation/graphLanes';

/**
 * Automation view state (#369): which lanes show their automation row and
 * which parameter it shows, each lane's read / write / touch / latch mode,
 * and whether the graph editor is open. Per browser tab, never part of a
 * project or of undo history.
 */
interface AutomationViewState {
  /** Track id → the lane key (`automationKey`) its automation row shows; '' = the first one. */
  lanes: Record<string, string>;
  modes: Record<string, AutomationMode>;
  /** The open graph editor, and the lane it was opened on (shown even before it has keys). */
  graph: { focus: LaneFocus | null } | null;
}

export const automationViewStore = createStore<AutomationViewState>()(() => ({
  lanes: {},
  modes: {},
  graph: null,
}));

export const automationViewActions = {
  toggleLane(trackId: string): void {
    automationViewStore.setState((s) => {
      const lanes = { ...s.lanes };
      if (trackId in lanes) delete lanes[trackId];
      else lanes[trackId] = '';
      return { lanes };
    });
  },
  showParam(trackId: string, laneKey: string): void {
    automationViewStore.setState((s) => ({ lanes: { ...s.lanes, [trackId]: laneKey } }));
  },
  setMode(trackId: string, mode: AutomationMode): void {
    automationViewStore.setState((s) => ({ modes: { ...s.modes, [trackId]: mode } }));
  },
  openGraph(focus: LaneFocus | null = null): void {
    automationViewStore.setState({ graph: { focus } });
  },
  closeGraph(): void {
    automationViewStore.setState({ graph: null });
  },
};

/** The lane key a track's automation row shows ('' = the first), or undefined when hidden. */
export const useAutomationLaneShown = (trackId: string) => useStore(automationViewStore, (s) => s.lanes[trackId]);
export const useAutomationMode = (trackId: string): AutomationMode =>
  useStore(automationViewStore, (s) => s.modes[trackId] ?? 'read');
export const useGraphEditor = () => useStore(automationViewStore, (s) => s.graph);
