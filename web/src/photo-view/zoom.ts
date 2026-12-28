export interface Size { width: number; height: number }
export interface Place { scale: number; x: number; y: number }

export const MAX_ZOOM = 6
export const WHOLE: Place = Object.freeze({scale: 1, x: 0, y: 0})

/** How large the whole photo is drawn in the window. */
export function fitted(photo: Size, stage: Size): Size {
  if (!photo.width || !photo.height) return stage
  const fit = Math.min(stage.width / photo.width, stage.height / photo.height)
  return {width: photo.width * fit, height: photo.height * fit}
}
/** Never smaller than the window or farther than its own edge, so the photo can't get lost. */
export function kept(place: Place, photo: Size, stage: Size): Place {
  const scale = Math.min(MAX_ZOOM, Math.max(1, place.scale)), shown = fitted(photo, stage)
  const limit = (value: number, size: number, room: number) => { const most = Math.max(0, (size * scale - room) / 2); return Math.min(most, Math.max(-most, value)) || 0 }
  return {scale, x: limit(place.x, shown.width, stage.width), y: limit(place.y, shown.height, stage.height)}
}
/** Zooms around one point, measured from the middle of the window: what is under the finger stays there. */
export function zoomed(place: Place, scale: number, at: {x: number; y: number}, photo: Size, stage: Size): Place {
  const next = Math.min(MAX_ZOOM, Math.max(1, scale)), by = next / place.scale
  return kept({scale: next, x: at.x - (at.x - place.x) * by, y: at.y - (at.y - place.y) * by}, photo, stage)
}
