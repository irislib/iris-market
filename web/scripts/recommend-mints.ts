// Suggests which mints new payments use, by the same idea as the Iris wallet: signed reviews and public
// "I take payments here" lists, each weighted by how much our public network trusts its author.
//   node scripts/recommend-mints.ts            show the ranking
//   node scripts/recommend-mints.ts --write    also put the mints that qualify first in shared/mints.json
import {readFile, writeFile} from 'node:fs/promises';
import {SocialGraph} from 'nostr-social-graph';
import {calculateRanking, createRankingSnapshot} from 'nostr-social-graph/ranking';
import {verifyEvent} from 'nostr-tools/pure';
import {readMint} from '../src/wallet/mints.ts';

export interface SignedEvent {id: string; pubkey: string; kind: number; created_at: number; tags: string[][]; content: string; sig: string}
export interface RankedMint {url: string; score: number; stars: number | null; reviews: number; people: number}

/** People take payments at a mint because an app added it for them, so use alone is never enough. */
export const NEEDED = {reviews: 3, stars: 4, people: 10};
/** What protected payments rely on: checking, locking and proving money. */
const FEATURES = ['7', '10', '11', '12'];

/** An author's say, from 0 (unknown or muted) to 1.5 (closest to the root). */
export function trustIn(graph: SocialGraph): (pubkey: string) => number {
  const ranking = calculateRanking(createRankingSnapshot(graph), {algorithm: 'pagerank', damping: .5});
  const muted = graph.getMutedByUser(graph.getRoot());
  return pubkey => muted.has(pubkey) || graph.isOvermuted(pubkey, 3) || !(ranking.directSeed > 0) ? 0 : Math.min(1.5, Math.max(0, ranking.get(pubkey) / ranking.directSeed));
}

function address(value: unknown): string | null {
  try {
    const url = new URL(String(value).trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname.includes('.') || /(^|\.)(testnut\.cashu\.space|local|onion)$|^[\d.]+$/.test(url.hostname)) return null;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch { return null; }
}

/** `same` maps an address to the one its mint is known by, so spellings of one mint count together. */
export function rankMints(events: readonly SignedEvent[], trust: (pubkey: string) => number, same: (url: string) => string = url => url): RankedMint[] {
  const said = new Map<string, {url: string; author: string; event: SignedEvent}>();
  const latestList = new Map<string, SignedEvent>();
  for (const event of events) {
    if (!(trust(event.pubkey) > 0) || !verifyEvent(event as never)) continue;
    if (event.kind === 10019 && !((latestList.get(event.pubkey)?.created_at ?? -1) >= event.created_at)) latestList.set(event.pubkey, event);
    if (event.kind !== 38000 || !event.tags.some(tag => tag[0] === 'k' && tag[1] === '38172')) continue;
    for (const [, value, type] of event.tags.filter(tag => tag[0] === 'u')) {
      const found = !type || type === 'cashu' ? address(value) : null;
      if (!found) continue;
      const url = same(found), key = event.pubkey + url;
      if (!((said.get(key)?.event.created_at ?? -1) >= event.created_at)) said.set(key, {url, author: event.pubkey, event});
    }
  }
  const mints = new Map<string, {stars: Map<string, number | null>; users: Set<string>}>();
  const at = (url: string) => mints.get(url) ?? mints.set(url, {stars: new Map(), users: new Set()}).get(url)!;
  for (const {url, author, event} of said.values()) at(url).stars.set(author, Number(/^\s*\[([1-5])\s*\/\s*5\]/.exec(event.content)?.[1]) || null);
  for (const [author, event] of latestList) for (const [name, value, ...units] of event.tags) {
    const url = name === 'mint' && (!units.some(Boolean) || units.includes('sat')) ? address(value) : null;
    if (url) at(same(url)).users.add(author);
  }
  return [...mints].map(([url, {stars, users}]) => {
    const people = new Set([...stars.keys(), ...users]);
    let score = 0, rated = 0, total = 0;
    for (const person of people) {
      const weight = trust(person), rating = stars.get(person), use = users.has(person) ? weight * .75 : 0;
      if (rating) { rated += weight; total += weight * rating; }
      const review = rating === undefined ? 0 : weight * ((rating ?? 4) - 3);
      score += review < 0 ? review : Math.max(review, use);
    }
    return {url, score, stars: rated ? total / rated : null, reviews: [...stars.values()].filter(Boolean).length, people: people.size};
  }).sort((a, b) => b.score - a.score || a.url.localeCompare(b.url));
}
export const qualifies = (mint: RankedMint) => mint.reviews >= NEEDED.reviews && (mint.stars ?? 0) >= NEEDED.stars && mint.people >= NEEDED.people;

const RELAYS = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://relay.ditto.pub'];
function ask(relay: string, filters: object[]): Promise<SignedEvent[]> {
  return new Promise(resolve => {
    const events: SignedEvent[] = [], socket = new WebSocket(relay);
    let open = filters.length;
    const done = () => { clearTimeout(timer); socket.close(); resolve(events); };
    const timer = setTimeout(done, 9000);
    socket.onopen = () => filters.forEach((filter, index) => socket.send(JSON.stringify(['REQ', 'm' + index, filter])));
    socket.onerror = done;
    socket.onmessage = ({data}) => {
      const [type, , event] = JSON.parse(String(data));
      if (type === 'EVENT') events.push(event);
      else if ((type === 'EOSE' || type === 'CLOSED') && !--open) done();
    };
  });
}

async function main() {
  const folder = new URL('../src/data/', import.meta.url), file = new URL('../../shared/mints.json', import.meta.url);
  const {root} = JSON.parse(await readFile(new URL('social-graph.provenance.json', folder), 'utf8'));
  const graph = await SocialGraph.fromBinary(root, new Uint8Array(await readFile(new URL('social-graph.bin', folder))));
  const trust = trustIn(graph), reviews = {kinds: [38000], '#k': ['38172'], limit: 500};
  const close = [...graph.getUsersByFollowDistance(1), ...graph.getUsersByFollowDistance(2)].filter(person => trust(person) > 0).sort((a, b) => trust(b) - trust(a)).slice(0, 900);
  const lists = [0, 300, 600].map(start => ({kinds: [10019], authors: close.slice(start, start + 300), limit: 400}));
  const answers = await Promise.all(RELAYS.map(relay => ask(relay, [reviews, {...reviews, authors: close.slice(0, 300)}, ...lists])));
  console.log(RELAYS.map((relay, index) => `${relay}: ${answers[index].length} events`).join('\n'));
  const events = [...new Map(answers.flat().map(event => [event.id, event])).values()];
  // Ask the leading mints who they are: two spellings with one key are one mint.
  const info = new Map<string, any>(), names = new Map<string, string>();
  await Promise.all(rankMints(events, trust).slice(0, 30).map(async ({url}) => {
    const reply = await fetch(url + '/v1/info', {signal: AbortSignal.timeout(8000), redirect: 'error'}).then(answer => answer.ok ? answer.json() : null).catch(() => null);
    if (reply) info.set(url, reply);
  }));
  const ranked = rankMints(events, trust);
  for (const {url} of ranked) if (info.get(url)?.pubkey && !names.has(info.get(url).pubkey)) names.set(info.get(url).pubkey, url);
  const lower = new Map([...info.keys()].map(url => [url.toLowerCase(), names.get(info.get(url).pubkey) ?? url]));
  const best = rankMints(events, trust, url => lower.get(url.toLowerCase()) ?? url).slice(0, 12).map(mint => {
    const about = info.get(mint.url), ready = !!about && readMint(mint.url, about).open && FEATURES.every(part => about.nuts?.[part]?.supported);
    return {...mint, ready, chosen: ready && qualifies(mint)};
  });
  console.table(best.map(({url, score, stars, reviews, people, ready, chosen}) => ({url, score: +score.toFixed(2), stars: stars && +stars.toFixed(1), reviews, people, ready, chosen})));
  const chosen = best.filter(mint => mint.chosen).map(mint => mint.url);
  if (!chosen.length) throw new Error('No mint qualifies. Nothing was changed.');
  if (!process.argv.includes('--write')) return;
  const old = JSON.parse(await readFile(file, 'utf8'));
  // Earlier mints stay last, so people can still move their money out. Delete them by hand when that is over.
  const text = JSON.stringify({payment: [...chosen, ...old.payment.filter((url: string) => !chosen.includes(url))], test: old.test}, null, 2) + '\n';
  await writeFile(file, text);
  await writeFile(new URL('../../crates/market-core/data/mints.json', import.meta.url), text);
  console.log('Wrote shared/mints.json. Look at the change before you commit it: these mints hold people’s money.');
}
if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) await main();
