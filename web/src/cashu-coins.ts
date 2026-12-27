/**
 * The coins in a payment code, read without the wallet library, which only loads when somebody pays.
 * One set of coins can be written as many codes: in another order, or in the older and the newer way. It is the same money.
 */
type Read = Map<unknown, unknown> | unknown[] | string | number | bigint | Uint8Array | undefined;

/** As much of CBOR as payment codes use. */
function readCbor(bytes:Uint8Array):Read {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const next = (depth:number):Read => {
    if (depth > 8) throw Error('Too deep');
    const head = view.getUint8(at++), kind = head >> 5, info = head & 31;
    let size = info;
    if (info === 24) size = view.getUint8(at++);
    else if (info === 25) { size = view.getUint16(at); at += 2; }
    else if (info === 26) { size = view.getUint32(at); at += 4; }
    else if (info === 27) { size = Number(view.getBigUint64(at)); at += 8; }
    else if (info > 27) throw Error('Not a payment code');
    if (kind === 0) return size;
    if (kind === 1) return -1 - size;
    if (kind === 7) return undefined;
    if (kind === 6) return next(depth + 1);
    if (size > bytes.length - at) throw Error('Cut off');
    if (kind === 2 || kind === 3) { const part = bytes.subarray(at, at += size); return kind === 2 ? part : new TextDecoder().decode(part); }
    if (kind === 4) return Array.from({length: size}, () => next(depth + 1));
    const map = new Map<unknown, unknown>();
    for (let i = 0; i < size; i++) { const key = next(depth + 1); map.set(key, next(depth + 1)); }
    return map;
  };
  return next(0);
}

function readCoins(code:string):string[] {
  const text = atob(code.slice(6).replace(/=+$/, '').replaceAll('-', '+').replaceAll('_', '/')), bytes = Uint8Array.from(text, char => char.charCodeAt(0));
  const rows:unknown[] = code.startsWith('cashuA')
    ? JSON.parse(new TextDecoder().decode(bytes)).token.flatMap((part:{proofs:{secret:unknown}[]}) => part.proofs.map(proof => proof.secret))
    : ((readCbor(bytes) as Map<string, Map<string, Map<string, unknown>[]>[]>).get('t') ?? []).flatMap(part => (part.get('p') ?? []).map(proof => proof.get('s')));
  return rows.filter((secret):secret is string => typeof secret === 'string' && !!secret);
}

const read = new Map<string, readonly string[]>();
/** One that cannot be read stands for itself. */
export function coinsOf(code:string):readonly string[] {
  let coins = read.get(code);
  if (!coins) {
    try { coins = readCoins(code); } catch { coins = []; }
    if (!coins.length) coins = [code];
    read.set(code, coins);
    if (read.size > 512) read.delete(read.keys().next().value!);
  }
  return coins;
}
/** Whether two codes hold the same money, or some of it. Only one of them can be collected. */
export const sameMoney = (a:string, b:string) => { if (a === b) return true; const coins = coinsOf(b); return coinsOf(a).some(coin => coins.includes(coin)); };
/** Gives codes that hold the same money the same name. */
export function moneyNames():(code:string)=>string {
  const names = new Map<string, string>();
  return code => {
    const coins = coinsOf(code), name = coins.map(coin => names.get(coin)).find(Boolean) ?? coins[0];
    for (const coin of coins) if (!names.has(coin)) names.set(coin, name);
    return name;
  };
}
