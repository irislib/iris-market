/** Whether someone has saved their profile's key, remembered on this device only. */
const WEEK = 7 * 86_400_000;
const name = (owner: string) => `market-backup-reminder:${owner}`;
const keep = (owner: string, until: string) => { try { localStorage.setItem(name(owner), until); } catch {} };
export const backupReminder = {
  /** Asks again a week after "Later", and never once it is saved. */
  due(owner: string, now = Date.now()) {
    if (!owner) return false;
    try { const until = localStorage.getItem(name(owner)); return until !== 'saved' && now >= Number(until ?? 0); } catch { return false; }
  },
  isSaved(owner: string) { try { return localStorage.getItem(name(owner)) === 'saved'; } catch { return false; } },
  later: (owner: string, now = Date.now()) => keep(owner, String(now + WEEK)),
  saved: (owner: string) => keep(owner, 'saved'),
};
