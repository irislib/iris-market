import {flushNow} from './account/flush.ts';
import {mount, unmount} from 'svelte';
import {durationLabel, type Retention} from './messaging/retention.ts';
import TimerDialog from './account/TimerDialog.svelte';

export function retentionLabel(policy: Retention) {
  if (policy.mode === 'keep') return 'Keep all messages on this device';
  if (policy.mode === 'expire') return 'Delete all messages on this device after ' + durationLabel(policy.seconds);
  return 'As set in each chat';
}

/** Says what happens to this chat's messages, only when something does. */
export function localTimerDescription(policy: Retention, seconds: number|null) {
  if (policy.mode === 'expire') return 'This device deletes all messages after ' + durationLabel(policy.seconds) + '.';
  if (!seconds) return '';
  return policy.mode === 'keep' ? 'This device keeps all messages anyway.' : 'The other person can still keep a copy.';
}

export type TimerEditor = {policy: Retention; save: (policy: Retention) => Promise<void>}
  | {seconds: number|null; save: (seconds: number|null) => Promise<void>};

/** Opens a modal editor; it removes itself when closed. */
export function editChatTimer(config: TimerEditor) {
  const view = mount(TimerDialog, {target: document.body, props: {config, onclose: () => { void unmount(view); }}});
  flushNow();
}
