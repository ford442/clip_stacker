import { editorActions, useHistoryVersion } from '../store/editorStore';

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function formatStepTime(timestamp: number): string {
  return timeFormat.format(new Date(timestamp));
}

/**
 * The Inspector's History tab: one row per undo step, oldest first. Clicking
 * a row undoes or redoes until that step is the last one applied; "Opened
 * project" goes back before the first step. Rows past the current position
 * are redoable and drawn dimmed.
 */
export function HistoryPanel() {
  // The step list lives in the history engine; this re-renders whenever it changes.
  useHistoryVersion();
  const rows = editorActions.historyRows();
  const current = rows.filter((row) => row.state !== 'undone').length;

  return (
    <div className="history-panel">
      <p className="muted history-panel-note">
        Click a step to go back to it. Every edit, including finishing, export and colour settings, is a step.
      </p>
      <ol className="history-list" aria-label="Edit history">
        <li>
          <button
            type="button"
            className={`history-row${current === 0 ? ' current' : ''}`}
            aria-current={current === 0 ? 'step' : undefined}
            onClick={() => editorActions.jumpToHistory(0)}
          >
            <span className="history-row-label">Opened project</span>
          </button>
        </li>
        {rows.map((row, index) => {
          const isCurrent = index + 1 === current;
          return (
            <li key={row.id}>
              <button
                type="button"
                className={`history-row history-row-${row.state}${isCurrent ? ' current' : ''}`}
                aria-current={isCurrent ? 'step' : undefined}
                title={row.state === 'undone' ? `Redo to ${row.label}` : `Undo to ${row.label}`}
                onClick={() => editorActions.jumpToHistory(index + 1)}
              >
                <span className="history-row-label">{row.label}</span>
                <time className="history-row-time" dateTime={new Date(row.timestamp).toISOString()}>
                  {formatStepTime(row.timestamp)}
                </time>
              </button>
            </li>
          );
        })}
      </ol>
      {rows.length === 0 && <div className="muted">No edits yet.</div>}
    </div>
  );
}
