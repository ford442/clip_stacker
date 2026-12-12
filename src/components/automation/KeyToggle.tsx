/**
 * The ◆ keyframe toggle next to an automatable field: hollow when the
 * parameter has no lane, filled when it has one, ringed when a key sits at
 * the playhead (clicking then removes that key; otherwise it adds one).
 */
export function KeyToggle({
  keyed,
  onKey,
  label,
  disabled,
  title,
  onClick,
}: {
  /** The parameter has a lane. */
  keyed: boolean;
  /** A key sits at the playhead. */
  onKey: boolean;
  /** Accessible name of the parameter ("Gain"). */
  label: string;
  disabled?: boolean | undefined;
  /** Overrides the default tooltip (a toggle that does not key at the playhead). */
  title?: string | undefined;
  onClick: () => void;
}) {
  const action = onKey ? 'Remove the key at the playhead' : keyed ? 'Add a key at the playhead' : 'Automate: add a first key at the playhead';
  return (
    <button
      type="button"
      className={`kf-toggle${keyed ? ' is-keyed' : ''}${onKey ? ' is-on-key' : ''}`}
      aria-pressed={keyed}
      aria-label={`${label} keyframe`}
      title={title ?? `${action} (${label})`}
      disabled={disabled}
      onClick={onClick}
    >
      {keyed ? '◆' : '◇'}
    </button>
  );
}
