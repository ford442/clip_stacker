import { LazyBoundary, lazyNamed } from '../LazyBoundary';
import { automationViewActions, useAutomationLaneShown, useGraphEditor } from '../../store/automationViewStore';

// The lane, the graph editor and the registry they use load on first open.
const BusAutomationLane = lazyNamed(() => import('./BusAutomationLane'), 'BusAutomationLane');
const GraphEditor = lazyNamed(() => import('./GraphEditor'), 'GraphEditor');

/** A lane bus's automation row, when its header's **A** shows it. */
export function AutomationLaneSlot({
  trackId,
  contentWidth,
  pixelsPerSecond,
}: {
  trackId: string;
  contentWidth: number;
  pixelsPerSecond: number;
}) {
  const shown = useAutomationLaneShown(trackId);
  if (shown === undefined) return null;
  return (
    <LazyBoundary label="Automation lane" fallback={null}>
      <BusAutomationLane trackId={trackId} laneKey={shown} contentWidth={contentWidth} pixelsPerSecond={pixelsPerSecond} />
    </LazyBoundary>
  );
}

/** The graph editor dialog, while open. */
export function GraphEditorSlot() {
  const graph = useGraphEditor();
  if (!graph) return null;
  return (
    <LazyBoundary label="Graph editor" fallback={null}>
      <GraphEditor focus={graph.focus} onClose={automationViewActions.closeGraph} />
    </LazyBoundary>
  );
}
