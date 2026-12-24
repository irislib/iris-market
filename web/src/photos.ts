const MAX_PHOTOS = 8

/** Every photo after the first. Unusable ones are left out instead of hiding the listing. */
export function morePhotos(tags: readonly (readonly string[])[], first: string | undefined): readonly string[] {
  const photos = new Set<string>()
  for (const [name, value] of tags) {
    if (name !== 'image' || !value || value === first || photos.size >= MAX_PHOTOS - 1) continue
    try {
      const url = new URL(value)
      if (url.protocol === 'https:' && url.hostname && !url.username && !url.password) photos.add(url.href)
    } catch { /* Not a photo address. */ }
  }
  return Object.freeze([...photos])
}

/** Uploaded photos are also written into the text for other apps. The page shows them on their own. */
export function withoutPhotos(description: string, photos: readonly (string | null | undefined)[]): string {
  const ends = photos.filter(Boolean).map(url => `](${url})`)
  return description.split('\n').filter(line => { const text = line.trim(); return !text.startsWith('![') || !ends.some(end => text.endsWith(end)) }).join('\n').trim()
}
