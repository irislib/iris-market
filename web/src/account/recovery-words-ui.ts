import {mount, unmount} from 'svelte'
import {flushNow} from './flush.ts'
import RecoveryWords from './RecoveryWords.svelte'

export interface RecoveryWordsView {
  words: string
  /** Somebody typed two of them back before, so they only want to see them. */
  saved: boolean
  /** The words also bring back the money that is here. */
  money: boolean
  /** So does the copy of orders and messages online. */
  orders: boolean
}

/** True once the person has shown that they wrote the words down. */
export function showRecoveryWords(config: RecoveryWordsView): Promise<boolean> {
  return new Promise(resolve => {
    const view = mount(RecoveryWords, {target: document.body, props: {config, onclose: (saved: boolean) => { void unmount(view); resolve(saved) }}})
    flushNow()
  })
}
