/** Whether a person said what became of their other device, or brought its money here. Remembered in this browser only. */
const name = (owner: string) => 'market-words-money:' + owner
export const lostDevice = {
  answered(owner: string) { try { return !!localStorage.getItem(name(owner)) } catch { return false } },
  answer(owner: string) { try { localStorage.setItem(name(owner), '1') } catch { /* It asks again next time. */ } },
}
