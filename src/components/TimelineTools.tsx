import { memo } from 'react';
import {
  uiActions,
  useDropEditMode,
  useLinkedRipple,
  useSnapEnabled,
  useTimelineTool,
} from '../store';
import type { DropEditMode, TimelineEditTool } from '../timeline/editModes';
import { PreviewRenderControls } from './PreviewRenderControls';
import { GraphEditorSlot } from './automation/AutomationSlots';
import { automationViewActions } from '../store/automationViewStore';

/**
 * Edit-mode tool cluster for the timeline chrome (#168 follow-up).
 *
 * Pure view over `uiStore`: the sticky tool, overwrite/insert drop mode, the
 * magnet and linked ripple. The edits themselves run through
 * `useTimelineActions` → `timeline/editModes.ts`, so lock guards and undo are
 * shared with the keyboard shortcuts listed next to each button.
 */

const TOOLS: { id: TimelineEditTool; label: string; key: string; title: string }[] = [
  { id: 'select', label: 'Select', key: 'V', title: 'Select tool — drag to move clips' },
  { id: 'ripple', label: 'Ripple', key: 'Q', title: 'Ripple trim — Alt+←/→ trims the out-point and later clips follow' },
  { id: 'roll', label: 'Roll', key: 'W', title: 'Roll — Alt+←/→ moves the edit after the selected clip' },
  { id: 'slip', label: 'Slip', key: 'Y', title: 'Slip — Alt+←/→ moves the source window, position stays' },
  { id: 'slide', label: 'Slide', key: 'U', title: 'Slide — Alt+←/→ moves the clip, neighbours compensate' },
];

const MODES: { id: DropEditMode; label: string; key: string; title: string }[] = [
  { id: 'overwrite', label: 'Overwrite', key: 'O', title: 'Drops cover clips already on the lane' },
  { id: 'insert', label: 'Insert', key: 'I', title: 'Drops push later clips on the lane' },
];

/**
 * Label plus a shortcut glyph; CSS shows only the glyph when the timeline is
 * narrow (container query in timeline.css). The button's aria-label carries
 * the name either way.
 */
function ToolLabel({ label, shortcut }: { label: string; shortcut: string }) {
  return (
    <>
      <span className="timeline-tool-key" aria-hidden="true">{shortcut}</span>
      <span className="timeline-tool-label">{label}</span>
    </>
  );
}

function TimelineToolsImpl() {
  const tool = useTimelineTool();
  const mode = useDropEditMode();
  const snap = useSnapEnabled();
  const linked = useLinkedRipple();

  return (
    <div className="timeline-tools" role="toolbar" aria-label="Edit tools">
      <div className="timeline-tools-group" role="group" aria-label="Edit tool">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`timeline-tool-btn${tool === t.id ? ' is-active' : ''}`}
            aria-pressed={tool === t.id}
            title={`${t.title} (${t.key})`}
            aria-label={t.label}
            onClick={() => uiActions.setTimelineTool(t.id)}
          >
            <ToolLabel label={t.label} shortcut={t.key} />
          </button>
        ))}
      </div>
      <div className="timeline-tools-group" role="group" aria-label="Drop mode">
        {MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            className={`timeline-tool-btn${mode === m.id ? ' is-active' : ''}`}
            aria-pressed={mode === m.id}
            title={`${m.title} (${m.key})`}
            aria-label={m.label}
            onClick={() => uiActions.setDropEditMode(m.id)}
          >
            <ToolLabel label={m.label} shortcut={m.key} />
          </button>
        ))}
      </div>
      <div className="timeline-tools-group" role="group" aria-label="Edit options">
        <button
          type="button"
          className={`timeline-tool-btn${snap ? ' is-active' : ''}`}
          aria-pressed={snap}
          title="Snap drops to the playhead, clip edges, markers, captions and beats (N)"
          aria-label="Snap"
          onClick={() => uiActions.setSnapEnabled((v) => !v)}
        >
          <ToolLabel label="Snap" shortcut="N" />
        </button>
        <button
          type="button"
          className={`timeline-tool-btn${linked ? ' is-active' : ''}`}
          aria-pressed={linked}
          title="Ripple every unlocked lane together instead of only the edited lane"
          aria-label="Link"
          onClick={() => uiActions.setLinkedRipple((v) => !v)}
        >
          <ToolLabel label="Link" shortcut="⇆" />
        </button>
        <button
          type="button"
          className="timeline-tool-btn"
          title="Automation graph editor: every keyed lane, with box select, tangents and snapping"
          aria-label="Graph"
          onClick={() => automationViewActions.openGraph()}
        >
          <ToolLabel label="Graph" shortcut="⌗" />
        </button>
      </div>
      <GraphEditorSlot />
      <PreviewRenderControls />
    </div>
  );
}

export const TimelineTools = memo(TimelineToolsImpl);
