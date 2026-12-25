import servers from '../../shared/media-servers.json' with {type: 'json'}

export interface MediaServer { upload: string; media: string; blocks?: string; storage?: string }

/** The demo keeps its files on this computer. */
function demoFiles() {
  const {document, location} = globalThis
  if (location && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && document?.documentElement?.dataset?.demoFiles === 'yes') return `${location.origin}/_demo/files`
}
/** Where public files go, and where everybody then reads them. The first one only takes files from people it knows.
 * One with `blocks` takes locked photos from everybody, and Market opens them at `media`. */
export function mediaServers(): MediaServer[] {
  const files = demoFiles()
  return files ? [{...servers.find(server => 'blocks' in server)!, upload: files, blocks: files}] : servers
}
/** Where to load a listing photo from. The demo has its own. */
export function photoSource(url: string) {
  return url.startsWith('https://market.iris.to/photo/') && demoFiles() ? url.replace('https://market.iris.to', location.origin) : url
}
/** Where locked files of private messages go. */
export function privateServer(): MediaServer {
  const files = demoFiles()
  return files ? {upload: files, media: files} : servers[0]
}
