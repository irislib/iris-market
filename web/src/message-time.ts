const clock: Intl.DateTimeFormatOptions = {hour: '2-digit', minute: '2-digit'}
const day: Intl.DateTimeFormatOptions = {month: 'short', day: 'numeric'}
const valid = (seconds: unknown) => {
  const date = typeof seconds === 'number' && Number.isFinite(seconds) ? new Date(seconds * 1000) : null
  return date && Number.isFinite(date.getTime()) ? date : null
}
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()

/** For lists: the clock today, the date before that, the year when it is not this one. */
export function messageTime(seconds: unknown, now = new Date()) {
  const date = valid(seconds)
  if (!date) return ''
  if (sameDay(date, now)) return date.toLocaleTimeString(undefined, clock)
  return date.toLocaleDateString(undefined, date.getFullYear() === now.getFullYear() ? day : {...day, year: 'numeric'})
}

/** Beside a message: always the clock, and the date when it was not today. */
export function messageMoment(seconds: unknown, now = new Date()) {
  const date = valid(seconds)
  if (!date) return ''
  const time = date.toLocaleTimeString(undefined, clock)
  return sameDay(date, now) ? time : messageTime(seconds, now) + ', ' + time
}
