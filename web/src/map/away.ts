/** Map data that did not arrive, as opposed to data that is missing or wrong. Asking again may help. */
export class MapAway extends Error {}
export const isAway = (error: unknown) => error instanceof MapAway || (error as Error)?.name === 'TimeoutError'
