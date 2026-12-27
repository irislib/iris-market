import list from '../../../shared/mints.json' with {type: 'json'};
/** Documented Cashu FakeWallet mint: its tokens are unbacked test money. */
export const TEST_MINT = list.test;
/** Services that hold the money for new payments, best first. */
export const PAYMENT_MINTS: string[] = list.payment;
export const DEFAULT_SUPPORTED_MINTS = [...PAYMENT_MINTS, TEST_MINT];
/** Only an explicit local developer configuration may enable this address. */
export function localTestMint(value:unknown):string {
  if(typeof value!=='string')throw new Error('Invalid local test mint.');
  const url=new URL(value);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new Error('Local test mint must be an explicit HTTP 127.0.0.1 port.');
  return url.origin;
}
export function configuredLocalTestMint(doc=globalThis.document,location=globalThis.location):string|undefined {
  if(!location||!['localhost','127.0.0.1','[::1]'].includes(location.hostname))return;
  const value=doc?.documentElement?.dataset?.demoMint;if(!value)return;
  try{return localTestMint(value);}catch{return;}
}
export const isTestMint = (mint:string) => {if(mint.replace(/\/+$/, '')===TEST_MINT)return true;try{return localTestMint(mint)===mint.replace(/\/+$/, '');}catch{return false;}};
export const mintUnitLabel = (mint:string,amount?:string|number|bigint) => (isTestMint(mint) ? 'test sat' : 'sat')+(String(amount)==='1'?'':'s');

export interface MintStatus {
  /** New money can go in, and come out again later. */
  open: boolean;
  /** What people with money there should know. Empty when there is nothing to do. */
  notice: string;
}
const seen = new Map<string, {until: number; status: Promise<MintStatus>}>();

/** Reads a mint's public description. A part it does not mention counts as working. */
export function readMint(url: string, info: any): MintStatus {
  const works = (part: string) => {
    const value = info?.nuts?.[part];
    return value?.disabled !== true && (!Array.isArray(value?.methods) || value.methods.some((item: any) => item?.method === 'bolt11' && String(item?.unit).toLowerCase() === 'sat'));
  };
  const takes = works('4'), pays = works('5');
  if (takes && pays) return {open: true, notice: ''};
  const name = new URL(url).hostname, words = String(info?.motd ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 300);
  return {open: false, notice: (pays ? `${name} takes no new money. Spend what you have there or move it out.` : `${name} no longer pays out to other wallets.`) + (words ? ` It says: “${words}”` : '')};
}

/** Asks a mint whether it still takes new money. Services like these close now and then, so every new payment checks. */
export function mintStatus(url: string, load: typeof fetch = globalThis.fetch): Promise<MintStatus> {
  if (isTestMint(url)) return Promise.resolve({open: true, notice: ''});
  const known = seen.get(url);
  if (known && known.until > Date.now()) return known.status;
  const entry = {until: Date.now() + 300_000, status: load(url + '/v1/info', {signal: AbortSignal.timeout(6000), credentials: 'omit'})
    .then(async answer => { if (!answer.ok) throw new Error('No answer'); return readMint(url, await answer.json()); })
    .catch(() => { entry.until = Date.now() + 30_000; return {open: false, notice: ''}; })};
  seen.set(url, entry);
  return entry.status;
}
/** A mint can describe itself and still refuse the rest. New payments go elsewhere for a minute. */
export function mintRefused(url: string) {
  if (!isTestMint(url)) seen.set(url, {until: Date.now() + 60_000, status: Promise.resolve({open: false, notice: ''})});
}
/** Those of these mints that take no new money right now. */
export async function closedMints(urls: string[]): Promise<string[]> {
  const states = await Promise.all(urls.map(url => mintStatus(url)));
  return urls.filter((_, index) => !states[index].open);
}
/** Resolves as soon as the highest-priority open mint responds, without waiting on slow fallback mints. */
export async function firstOpenMint(urls: readonly string[], load: typeof fetch = globalThis.fetch): Promise<{mint?: string; closed: Record<string, string>}> {
  const checks = urls.map(url => mintStatus(url, load));
  const closed: Record<string, string> = {};
  for (let index = 0; index < urls.length; index++) {
    const status = await checks[index];
    if (status.open) return {mint: urls[index], closed};
    closed[urls[index]] = status.notice;
  }
  return {closed};
}
