import {mount, unmount} from 'svelte'
import PhotoView from './photo-view/PhotoView.svelte'

export interface PhotoViewOptions {
  sources: readonly string[]
  title?: string
  /** The photo to start with. */
  index?: number
  /** Shown when a photo can't be loaded. */
  fallback?: string
}

/** Opens photos over the whole window. Gives back the one that was showing when it closed. */
export function openPhotos(options: PhotoViewOptions): Promise<number> {
  return new Promise(resolve => {
    const view = mount(PhotoView, {target: document.body, props: {...options, onclose: (index: number) => { void unmount(view); resolve(index) }}})
  })
}
