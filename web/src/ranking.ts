import homeFeed from '../../shared/home-feed.json' with {type:'json'};
export interface RankableListing {
  id:string;author:string;category?:string;title?:string;description?:string;tags?:readonly string[];createdAt?:number;
  coordinates?:readonly [number,number]|null;locationBounds?:readonly [number,number,number,number]|null;
}
export interface RankingRelation {distance?:number|null;knownFollowerCount?:number}
export interface RankingOptions<T extends RankableListing> {
  relationFor?:(pubkey:string)=>RankingRelation|null;query?:string;now?:number;
  sort?:'suggested'|'social'|'newest';aiScoreFor?:(listing:T)=>number|null|undefined;
  personalScoreFor?:(listing:T)=>number|null|undefined;location?:readonly [number,number]|null;
}
const DAY=86400
const text=(value:unknown,max=2000)=>String(value??'').slice(0,max).normalize('NFKC').trim().toLowerCase()
const finite=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:0
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0
const words=(value:unknown,max=2000)=>text(value,max).match(/[\p{L}\p{N}]+/gu)||[]
const stopWords=new Set(['a','an','the','and','or','for','with','to','in','on','at','of','from','by','near','under','over','my','me','i','want','looking','find','show','please'])
const point=(value:readonly number[]|null|undefined):value is readonly [number,number]=>Array.isArray(value)&&value.length===2&&value.every(Number.isFinite)&&Math.abs(value[0])<=180&&Math.abs(value[1])<=90
function distance(a:readonly [number,number],b:readonly [number,number]){
  const rad=Math.PI/180,lat=(b[1]-a[1])*rad,lon=(b[0]-a[0])*rad
  return 12742*Math.asin(Math.sqrt(Math.min(1,Math.sin(lat/2)**2+Math.cos(a[1]*rad)*Math.cos(b[1]*rad)*Math.sin(lon/2)**2)))
}
function nearby(listing:RankableListing,location:readonly [number,number]|null|undefined){
  if(!point(location)||!point(listing.coordinates))return 0
  let km=distance(location,listing.coordinates),confidence=1
  const box=listing.locationBounds
  if(Array.isArray(box)&&box.length===4&&box.every(Number.isFinite)&&box[0]>=-180&&box[2]<=180&&box[1]>=-90&&box[3]<=90&&box[0]<=box[2]&&box[1]<=box[3]){
    // Geohash centers are approximate. Distance to the cell avoids pretending
    // its center is the address; coarse cells provide little or no local boost.
    const lat=Math.max(box[1],Math.min(box[3],location[1])),lon=Math.max(box[0],Math.min(box[2],location[0]))
    km=Math.min(...[lon,box[0],box[2]].map(value=>distance(location,[value,lat])))
    const uncertainty=distance([box[0],box[1]],[box[2],box[3]])/2
    confidence=Math.max(0,1-uncertainty/100)
  }
  // Missing or far-away coordinates are neutral, never a negative score.
  return 2*Math.max(0,1-km/100)*confidence
}
function stem(word:string){
  if(word.length>4&&word.endsWith('ies'))return word.slice(0,-3)+'y'
  if(word.length>4&&/(?:ch|sh|x|z|ss|o)es$/.test(word))return word.slice(0,-2)
  if(word.length>3&&word.endsWith('s')&&!/(?:ss|us|is)$/.test(word))return word.slice(0,-1)
  return word
}
function lexical(listing:RankableListing,terms:string[]){
  if(!terms.length)return 0
  const title=words(listing.title,300),tags=new Set(words([listing.category,...(listing.tags||[]).slice(0,16)].join(' '),1200)),body=new Set(words(listing.description)),titleSet=new Set(title)
  const withStems=(values:Set<string>)=>{const out=new Set(values);for(const w of values)out.add(stem(w));return out}
  const titleStems=withStems(titleSet),tagStems=withStems(tags),bodyStems=withStems(body)
  const coverage=(exact:Set<string>,stems:Set<string>)=>terms.reduce((sum,term)=>sum+(exact.has(term)?1:stems.has(stem(term))?.85:0),0)/terms.length
  const phrase=(` ${title.join(' ')} `).includes(` ${terms.join(' ')} `)?1:0
  return Math.min(1,.65*coverage(titleSet,titleStems)+.2*coverage(tags,tagStems)+.1*coverage(body,bodyStems)+.25*phrase)
}
// Verified events and their tag arrays are immutable. Cache only their text
// match for the active query; graph, freshness and AI scores can still change.
let lexicalQuery = ''
let lexicalScores = new WeakMap<RankableListing, number>()
const normalizedTitles = new WeakMap<RankableListing, string>()
function normalizedTitle(listing: RankableListing) {
  if (!Object.isFrozen(listing)) return words(listing.title).join(' ')
  let value = normalizedTitles.get(listing)
  if (value === undefined) {
    value = words(listing.title).join(' ')
    normalizedTitles.set(listing, value)
  }
  return value
}
function lexicalScorer(terms:string[]) {
  const key = terms.join(' ')
  if (key !== lexicalQuery) {
    lexicalQuery = key
    lexicalScores = new WeakMap()
  }
  if (!terms.length) return () => 0
  const scores = lexicalScores
  return (listing:RankableListing) => {
    if (!Object.isFrozen(listing) || !Object.isFrozen(listing.tags)) return lexical(listing, terms)
    const known = scores.get(listing)
    if (known !== undefined) return known
    const score = lexical(listing, terms)
    scores.set(listing, score)
    return score
  }
}
interface Scored<T>{listing:T;score:number;time:number;id:string}
interface AuthorQueue<T>{items:Scored<T>[];index:number;shown:number;score:number}
const byBase=<T>(a:Scored<T>,b:Scored<T>)=>b.score-a.score||b.time-a.time||compare(a.id,b.id)
const byQueue=<T>(a:AuthorQueue<T>,b:AuthorQueue<T>)=>b.score-a.score||byBase(a.items[a.index],b.items[b.index])

/** Public signals only. Graph proximity is evidence, not identity verification. */
export function rankListings<T extends RankableListing>(listings:T[],{relationFor=()=>null,query='',now=Date.now()/1000,sort='suggested',aiScoreFor=()=>undefined,personalScoreFor,location}:RankingOptions<T>={}):T[]{
  if(sort==='newest')return [...listings].sort((a,b)=>finite(b.createdAt)-finite(a.createdAt)||compare(a.id,b.id))
  const terms=[...new Set(words(query,500).filter(term=>!stopWords.has(term)))].slice(0,16)
  const textScore = lexicalScorer(terms)
  const remainder:T[]=[]
  const rows:Scored<T>[]=[]
  const relations=new Map<string,RankingRelation|null>(),authors=new Map<string,Scored<T>[]>()
  const home=sort==='suggested' && !query.trim()
  for(const listing of listings){
    if(!relations.has(listing.author)){try{relations.set(listing.author,relationFor(listing.author))}catch{relations.set(listing.author,null)}}
    const relation=relations.get(listing.author),steps=relation?.distance
    const graph=(steps===0||steps===1?2.5:steps===2?1.5:steps===3?.75:0)+Math.min(1.25,Math.log2(1+Math.max(0,finite(relation?.knownFollowerCount)))/4)
    const time=finite(listing.createdAt),freshness=time>0?2.5*Math.pow(.5,Math.max(0,finite(now)-time)/(14*DAY)):0
    const literal=textScore(listing)
    let ai:number|null|undefined;try{ai=aiScoreFor(listing)}catch{/* Inference failures must leave ordinary ranking usable. */}
    const relevance=typeof ai==='number'&&Number.isFinite(ai)&&ai>=0&&ai<=1?(terms.length?.85*ai+.15*literal:ai):literal
    let personal=0
    if(home&&personalScoreFor){try{const p=personalScoreFor(listing);if(typeof p==='number'&&Number.isFinite(p)&&p>0)personal=Math.min(1,p)}catch{/* Personalization failures must leave ordinary ranking usable. */}}
    const score=(sort==='social'?8*relevance+16*graph:home?homeFeed.ranking.relevanceWeight*relevance+homeFeed.ranking.graphWeight*graph+homeFeed.ranking.personalWeight*personal:32*relevance+graph)+freshness+nearby(listing,location)
    rows.push({listing,score,time,id:listing.id})
  }
  if(home){
    const titles=new Set<string>()
    for(const row of rows.sort(byBase)){
      const title=normalizedTitle(row.listing)
      if(title && titles.has(title))row.score-=homeFeed.ranking.repeatTitlePenalty
      titles.add(title)
    }
  }
  if(home && rows.length>1000){
    rows.sort(byBase)
    for(const row of rows.splice(1000))remainder.push(row.listing)
  }
  for(const row of rows){
    const key=row.listing.author,items=authors.get(key)
    if(items)items.push(row);else authors.set(key,[row])
  }
  // Each author's remaining rows share the same diversity penalty, so only
  // its best row belongs in the heap. This replaces the repeated full scan.
  const heap:AuthorQueue<T>[]=[]
  const push=(entry:AuthorQueue<T>)=>{heap.push(entry);let index=heap.length-1;while(index>0){const parent=(index-1)>>1;if(byQueue(heap[parent],entry)<=0)break;heap[index]=heap[parent];index=parent}heap[index]=entry}
  const pop=()=>{const first=heap[0],last=heap.pop();if(heap.length){let index=0;heap[0]=last;while(true){const left=index*2+1;if(left>=heap.length)break;const right=left+1,next=right<heap.length&&byQueue(heap[right],heap[left])<0?right:left;if(byQueue(last,heap[next])<=0)break;heap[index]=heap[next];index=next}heap[index]=last}return first}
  for(const items of authors.values()){items.sort(byBase);push({items,index:0,shown:0,score:items[0].score})}
  const output:T[]=[]
  // Each further listing from a seller keeps a shrinking share of its score (as in nostreddit),
  // and on Home a seller never appears twice in a row while another seller is waiting (as in iris-client).
  const {authorRepeatDecay:decay,authorRepeatSteps:steps}=homeFeed.ranking
  // Search keeps its gentler, capped penalty so relevant inventory from one seller is not buried.
  const repeated=(score:number,shown:number)=>{if(!home)return score-Math.min(3,1.5*shown);const factor=Math.pow(decay,Math.min(steps,shown));return score>=0?score*factor:score/factor}
  let previous:AuthorQueue<T>|undefined
  while(heap.length){
    let entry=pop()
    if(home&&entry===previous&&heap.length){const next=pop();push(entry);entry=next}
    output.push(entry.items[entry.index].listing);entry.index++;entry.shown++;previous=entry
    if(entry.index<entry.items.length){entry.score=repeated(entry.items[entry.index].score,entry.shown);push(entry)}
  }
  return output.concat(remainder)
}
