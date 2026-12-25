const turn = () => new Promise(resolve => setImmediate(resolve))

/**
 * A pretend server. The feed keeps one connection a server and reads older listings over it.
 * Every such read also shows up in `sockets` as a row of its own, so a test can answer it apart.
 */
export function pretendRelay({autoOpen = false} = {}) {
  class Reader {
    constructor(socket, frame) { this.socket = socket; this.url = socket.url; this.sent = [frame]; this.id = frame[1]; this.readyState = 1 }
    get closed() { return this.readyState === 3 }
    get onmessage() { return this.socket.onmessage }
    open() { return turn() }
    frame(value) { this.socket.frame(value) }
    record(event) { this.frame(['EVENT', this.id, event]) }
    eose() { this.frame(['EOSE', this.id]) }
  }
  return class Socket {
    static sockets = []
    static get instances() { return this.sockets }
    static set instances(value) { this.sockets = value }
    constructor(url) {
      this.url = url; this.readyState = 0; this.sent = []; this.readers = new Map(); Socket.sockets.push(this)
      if (autoOpen) queueMicrotask(() => this.open())
    }
    get closed() { return this.readyState === 3 }
    /** Resolves once the feed has sent what it asks for on a new connection. */
    open() { if (this.readyState === 0) { this.readyState = 1; this.onopen?.() } return turn() }
    send(text) {
      const frame = JSON.parse(text), id = String(frame[1])
      if (!id.startsWith('older-')) { this.sent.push(frame); return }
      if (frame[0] === 'REQ') { const reader = new Reader(this, frame); this.readers.set(id, reader); Socket.sockets.push(reader) }
      else { const reader = this.readers.get(id); reader.sent.push(frame); reader.readyState = 3 }
    }
    frame(value) { this.onmessage?.({data: JSON.stringify(value)}) }
    receive(value) { this.frame(value) }
    record(event) { this.frame(['EVENT', this.sent[0][1], event]) }
    eose() { this.frame(['EOSE', this.sent[0][1]]) }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      for (const reader of this.readers.values()) reader.readyState = 3
      this.onclose?.()
    }
  }
}
