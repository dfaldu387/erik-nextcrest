// The steps of a property import, in the order they run. The commit reports which one it is on, and the progress bar in
// the top bar shows them as a checklist: done, running now, and still to come.

export const IMPORT_STAGES = {
  reading: 'Reading saved files',
  properties: 'Saving properties',
  phones: 'Saving phone numbers',
  matching: 'Matching conversations',
  responders: 'Marking responders',
  finishing: 'Finishing up',
} as const;

/** The steps of finishing an interrupted import. The properties are already saved, so the first step reads the files back. */
export function plannedResumeStages(): string[] {
  return [IMPORT_STAGES.reading, IMPORT_STAGES.phones, IMPORT_STAGES.matching, IMPORT_STAGES.responders, IMPORT_STAGES.finishing];
}

export type StepState = 'done' | 'running' | 'upcoming';

/**
 * The steps this import will run. Phone numbers are saved only when the file has some, so that step is left out otherwise
 * and never shows as "upcoming" when it will not happen.
 */
export function plannedStages(hasPhones: boolean): string[] {
  return [
    IMPORT_STAGES.properties,
    ...(hasPhones ? [IMPORT_STAGES.phones] : []),
    IMPORT_STAGES.matching,
    IMPORT_STAGES.responders,
    IMPORT_STAGES.finishing,
  ];
}

/**
 * The state of each planned step while `current` is running: the steps before it are done, it is running, and the steps
 * after it are upcoming. A current step that is not in the plan marks nothing as running.
 */
export function stepStates(planned: string[], current: string): StepState[] {
  const at = planned.indexOf(current);
  return planned.map((_, index) => (at === -1 ? 'upcoming' : index < at ? 'done' : index === at ? 'running' : 'upcoming'));
}
