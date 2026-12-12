/**
 * Transition uniforms `custom0` … `custom3`, keyed over the transition's
 * progress. Their own module so the transition shader template and the
 * (eager) transition editor name them without loading the whole registry.
 */

export const TRANSITION_CUSTOM_SLOTS = 4;

/** `transition.custom0` … `custom3`: registry ids, and their keys in `ClipTransition.automation`. */
export const TRANSITION_CUSTOM_PARAM_IDS: readonly string[] = Array.from(
  { length: TRANSITION_CUSTOM_SLOTS },
  (_, i) => `transition.custom${i}`,
);
