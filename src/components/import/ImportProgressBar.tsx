import { Circle, CircleCheck, LoaderCircle, X } from 'lucide-react';
import { formatCount } from '@/lib/format';
import { progressPercent, useImportJob } from '@/lib/importJobs';
import { IMPORT_STAGES, stepStates, type StepState } from '@/lib/importStages';

const STEP_WORDS: Record<StepState, string> = { done: 'done', running: 'in progress', upcoming: 'next' };

/**
 * Shows the background import across the top of every page. Hidden when no import has run.
 * While it runs it is a checklist of the steps: the ones finished, the one running now, and the ones still to come.
 * The row count and percentage describe the property inserts, the first step. The steps after it have no row count, so
 * the bar pulses to show the job is still working instead of sitting at 100%.
 */
export function ImportProgressBar() {
  const { state, dismiss } = useImportJob();
  if (state.status === 'idle') return null;

  const percent = progressPercent(state.done, state.total);
  const counts = `${formatCount(state.done)} of ${formatCount(state.total)} rows imported`;

  if (state.status === 'running') {
    const states = stepStates(state.stages, state.stage);
    const savingRows = state.stage === IMPORT_STAGES.properties;

    return (
      <div role="status" aria-live="polite" className="border-b border-border bg-card px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
          <span className="font-semibold">{state.heading}</span>
          <span className="text-muted-foreground">Keep this tab open until it finishes.</span>
        </div>

        <ol aria-label="Import steps" className="mt-2 flex flex-wrap items-center gap-y-1.5 text-xs">
          {state.stages.map((name, index) => {
            const step = states[index];
            return (
              <li key={name} aria-current={step === 'running' ? 'step' : undefined} className="flex items-center">
                {index > 0 && <span aria-hidden="true" className={`mx-2 h-px w-5 ${states[index - 1] === 'done' ? 'bg-green-600/60' : 'bg-border'}`} />}
                {step === 'done' && <CircleCheck size={15} aria-hidden="true" className="mr-1.5 shrink-0 text-green-600 dark:text-green-400" />}
                {step === 'running' && <LoaderCircle size={15} aria-hidden="true" className="mr-1.5 shrink-0 animate-spin text-brand" />}
                {step === 'upcoming' && <Circle size={15} aria-hidden="true" className="mr-1.5 shrink-0 text-muted-foreground/60" />}
                <span className={step === 'running' ? 'font-medium text-foreground' : 'text-muted-foreground'}>
                  {name}
                  <span className="sr-only"> ({STEP_WORDS[step]})</span>
                </span>
                {step === 'running' && savingRows && (
                  <span className="ml-2 tabular-nums text-muted-foreground">
                    {formatCount(state.done)} of {formatCount(state.total)} · {percent}%
                  </span>
                )}
              </li>
            );
          })}
        </ol>

        {savingRows ? (
          <div
            role="progressbar"
            aria-label="Rows imported"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-brand transition-[width] duration-300" style={{ width: `${percent}%` }} />
          </div>
        ) : (
          <div role="progressbar" aria-busy="true" aria-label={state.stage} className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full w-full animate-pulse rounded-full bg-brand/60" />
          </div>
        )}
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div role="alert" className="flex items-center justify-between gap-3 border-b border-red-300 bg-red-50 px-4 py-2 text-xs text-red-900 dark:bg-red-950 dark:text-red-200">
        <span>Import stopped: {state.message}</span>
        <button type="button" onClick={dismiss} aria-label="Dismiss import status" className="rounded p-1 hover:bg-black/5">
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div role="status" className="flex items-center justify-between gap-3 border-b border-border bg-card px-4 py-2 text-xs">
      <span className="flex items-center font-medium">
        <CircleCheck size={15} aria-hidden="true" className="mr-1.5 shrink-0 text-green-600 dark:text-green-400" />
        {counts}
      </span>
      <button type="button" onClick={dismiss} aria-label="Dismiss import status" className="rounded p-1 hover:bg-black/5">
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
