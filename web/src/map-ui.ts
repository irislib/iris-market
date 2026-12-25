import { setLoadingStatus } from './loading-status.ts';
import {translateListingTitle} from './translation-content.ts';
import { byId } from './dom.ts';
import { createViewportDiscovery } from './map/discovery.ts';
import { mapCellSelector } from './map/geohash.ts';
const $=byId;
export const darkAppearance = () => document.documentElement.dataset.appearance === 'dark' || (document.documentElement.dataset.appearance !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
export function setupMap({ getListings, getPriceLabel, getFitKey = () => '', onSelect, onVisibilityChange = () => {}, onDiscover = () => {}, isDiscoveryLimited = () => false }: {getListings:()=>any[];getPriceLabel:(listing:any)=>string|undefined;getFitKey?:()=>string;onSelect:(listing:any)=>void;onVisibilityChange?:(visible:boolean)=>void;onDiscover?:(cells:string[], observed:string[])=>void;isDiscoveryLimited?:()=>boolean}) {
  let instance, loading, visible = false, disposed = false, lastFitKey: string | null = null;
  let interval: ReturnType<typeof setInterval> | undefined;
  const mappable=(listings=getListings())=>listings.filter(item=>item.coordinates||item.serviceAreas);
  let selectForViewport:typeof import('./map/index.ts').listingsForViewport;
  let discovery: ReturnType<typeof createViewportDiscovery> | undefined;
  const stats = async () => {
    if (!instance) return;
    const data = await instance.getStorageStats();
    $('map-usage').textContent = `${(data.bytes / 1048576).toFixed(1)} / ${Math.round(data.maxBytes / 1048576)} MB`;
  };
  function syncInterval() {
    clearInterval(interval);
    interval = undefined;
    if (visible && !disposed) {
      interval = setInterval(() => { if (visible) stats().catch(() => {}); }, 5000);
    }
  }
  function paintToggle() {
    const button = $('map-toggle');
    button.setAttribute('aria-pressed', String(visible));
  }
  paintToggle();
  async function setVisible(next: boolean) {
    const changed = visible !== next;
    visible = next;
    paintToggle();
    $('map-panel').hidden = !visible;
    $('listings').hidden = visible;
    syncInterval();
    if (changed) onVisibilityChange(visible);
    discovery?.setActive(visible);
    if (!visible) return;
    refresh();
    if (instance) { instance.resize(); discovery?.update(instance.viewport()); return; }
    if (loading) return;
    setLoadingStatus($('map-status'), 'Loading map…', true);
    loading = (async () => {
      try {
        const [{ createMarketMap, listingsForViewport }, { default: publishedCells }] = await Promise.all([
          import('./map/index.ts'),
          import('./data/map-cells.json', { with: { type: 'json' } }),
        ]);
        if (disposed) return;
        selectForViewport=listingsForViewport;
        if (!discovery) {
          discovery = createViewportDiscovery(onDiscover,{regionalCover:true, observedCells:mapCellSelector(publishedCells)});
          discovery.setActive(visible);
        }
        const map = await createMarketMap($('map-canvas'), { listings: mappable(), getPriceLabel, translateTitle:translateListingTitle, dark: darkAppearance(), cacheMiB: Number($('map-cache').value), onSelect, onViewport: value => {discovery?.update(value);if(instance)refresh();}, onError: () => { if (visible) setLoadingStatus($('map-status'), 'Map unavailable'); } });
        if (disposed) { await map.destroy(); return; }
        instance = map;
        await instance.setDark(darkAppearance());
        if (visible) { instance.resize(); refresh(); await stats(); }
      } catch {
        if (visible) setLoadingStatus($('map-status'), 'Map unavailable. Switch back to Grid or List and reopen Map to try again.');
      }
      finally { loading = null; }
    })();
  }
  function refresh() {
    if (!visible || !instance) return;
    const listings = getListings(), located = mappable(listings);
    const fitKey = getFitKey();
    const shouldFit = lastFitKey !== null && lastFitKey !== fitKey;
    lastFitKey = fitKey;
    const inView=selectForViewport(located,instance.viewport());
    instance.setListings(located.length>1000&&!shouldFit?inView:located, shouldFit ? { fit: true } : undefined);
    const currentInView = shouldFit ? selectForViewport(located, instance.viewport()) : inView;
    const status = isDiscoveryLimited()
      ? 'Map listing limit reached for this session.'
      : currentInView.length
        ? `${currentInView.length} mapped ${currentInView.length===1?'listing':'listings'} in view`
        : located.length
          ? `${located.length} mapped ${located.length===1?'listing':'listings'} outside this view`
          : listings.length
            ? (listings.length === 1 ? 'This listing doesn’t have a map location.' : `None of these ${listings.length} listings have a map location.`)
            : 'No shared listing locations in view yet.';
    setLoadingStatus($('map-status'), status);
  }
  const theme = () => instance?.setDark(darkAppearance()).catch(() => {});
  const watcher = matchMedia('(prefers-color-scheme: dark)'); watcher.addEventListener('change', theme);
  window.addEventListener('market-themechange', theme);
  $('map-toggle').onclick = () => { void setVisible(true); };
  $('map-cache').onchange = async () => { try { await instance?.setCacheMiB(Number($('map-cache').value)); await stats(); try { localStorage.setItem('market-map-cache', $('map-cache').value); } catch {} } catch { setLoadingStatus($('map-status'), 'Could not change map storage.'); } };
  try { const saved = localStorage.getItem('market-map-cache'); if (['64','128','256','512'].includes(saved)) $('map-cache').value = saved; } catch {}
  $('map-clear').onclick = async () => { try { await instance?.clearCache(); await stats(); } catch { setLoadingStatus($('map-status'), 'Could not clear downloaded maps.'); } };
  window.addEventListener('pagehide', () => { disposed = true; discovery?.dispose(); clearInterval(interval); interval = undefined; watcher.removeEventListener('change', theme); window.removeEventListener('market-themechange', theme); instance?.destroy(); });
  return { refresh, setVisible, isVisible: () => visible, refreshDiscovery: () => discovery?.refresh() };
}
