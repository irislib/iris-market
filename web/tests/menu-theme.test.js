import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTheme } from '../src/theme.ts';
import { setupHeaderMenu, setupHeaderIdentity, setupStickyHeader } from '../src/menu.ts';

class Element extends EventTarget {
  constructor() { super(); this.children=[]; this.dataset={}; this.attributes=new Map(); this.hidden=false; this.classes=new Set(); this.style={props:new Map(),setProperty(name,value){this.props.set(name,value);}}; this.classList={toggle:(name,on)=>on?this.classes.add(name):this.classes.delete(name)}; }
  append(...children) { for (const child of children) { child.parent=this; this.children.push(child); } }
  get childNodes() { return this.children; }
  replaceChildren(...children) { this.children=[]; this.append(...children); }
  contains(child) { return child===this || this.children.some(node=>node.contains(child)); }
  setAttribute(name,value) { this.attributes.set(name,String(value)); }
  getAttribute(name) { return this.attributes.get(name)??null; }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() { document.activeElement=this; emit(document,'focusin',{target:this}); }
  blur() { if (document.activeElement===this) document.activeElement=null; emit(this,'focusout',{target:this}); this.parent?.dispatchEvent(new Event('focusout')); }
  click() { this.onclick?.(new Event('click')); }
  closest(selector) {
    if (selector==='[data-menu-dismiss]' && this.dismiss) return this;
    if (selector==='[role="radiogroup"]' && this.group) return this;
    return this.parent?.closest(selector) ?? null;
  }
  querySelectorAll() { return this.children; }
  querySelector(selector='') { return this.children.find(child=>!selector.includes(':not([hidden])') || !child.hidden); }
}
function emit(target,type,properties={}) {
  const event=new Event(type,{cancelable:true});
  for (const [key,value] of Object.entries(properties)) Object.defineProperty(event,key,{value});
  target.dispatchEvent(event); return event;
}
function fixture({mode='system',dark=false,storageBlocked=false}={}) {
  const trigger=new Element(),panel=new Element(),settings=new Element(),group=new Element(),outside=new Element(),legacy=new Element(),select=new Element();
  settings.dismiss=true;group.group=true;panel.hidden=true;panel.append(settings,group);
  const segments=['light','dark','system'].map(value=>{const button=new Element();button.dataset.themePreference=value;return button;});group.append(...segments);
  const document=new EventTarget();document.activeElement=outside;document.documentElement={dataset:{appearance:mode}};
  document.getElementById=id=>({'header-menu-button':trigger,'header-menu':panel}[id]);
  document.querySelectorAll=selector=>selector==='.theme-select'?[select]:selector==='.theme-toggle'?[legacy]:segments;
  const window=new EventTarget(),media=new EventTarget(),stored=[];media.matches=dark;
  Object.assign(globalThis,{document,window,matchMedia:()=>media,localStorage:{setItem(key,value){if(storageBlocked)throw Error('Blocked');stored.push([key,value]);}}});
  const theme=setupTheme(),menu=setupHeaderMenu();
  return{trigger,panel,settings,group,outside,segments,legacy,select,document,window,media,stored,theme,menu,close(){menu.destroy();theme.destroy();}};
}

test('menu opens to Settings, Escape restores focus, and outside interactions dismiss without stealing focus',()=>{
  const f=fixture();emit(f.trigger,'click');assert.equal(f.panel.hidden,false);assert.equal(f.trigger.attributes.get('aria-expanded'),'true');assert.equal(f.document.activeElement,f.settings);
  emit(f.document,'keydown',{key:'Escape'});assert.equal(f.panel.hidden,true);assert.equal(f.document.activeElement,f.trigger);
  emit(f.trigger,'keydown',{key:'ArrowDown'});assert.equal(f.panel.hidden,false);
  emit(f.document,'pointerdown',{target:f.segments[1]});assert.equal(f.panel.hidden,false);
  f.outside.focus();assert.equal(f.panel.hidden,true);assert.equal(f.document.activeElement,f.outside);
  emit(f.trigger,'click');emit(f.document,'pointerdown',{target:f.outside});assert.equal(f.panel.hidden,true);f.close();
});

test('settings dismisses before routing and a theme choice keeps the menu open',()=>{
  const f=fixture();emit(f.trigger,'click');emit(f.segments[1],'click');emit(f.panel,'click',{target:f.segments[1]});
  assert.equal(f.theme.get(),'dark');assert.equal(f.panel.hidden,false);
  let route=false;f.panel.addEventListener('click',()=>{route=true;assert.equal(f.panel.hidden,true);});
  emit(f.panel,'click',{target:f.settings});assert.equal(route,true);assert.equal(f.document.activeElement,f.trigger);f.close();
});

test('existing preference is preserved; radio arrow keys select and persist exactly one mode',()=>{
  const f=fixture({mode:'dark'});assert.deepEqual(f.stored,[]);assert.equal(f.segments[1].attributes.get('aria-checked'),'true');assert.equal(f.segments[1].tabIndex,0);
  const event=emit(f.segments[1],'keydown',{key:'ArrowRight'});assert.equal(event.defaultPrevented,true);assert.equal(f.theme.get(),'system');assert.equal(f.document.activeElement,f.segments[2]);
  assert.deepEqual(f.stored,[['market-appearance','system']]);assert.deepEqual(f.segments.map(button=>button.attributes.get('aria-checked')),['false','false','true']);
  emit(f.segments[2],'keydown',{key:'Home'});assert.equal(f.theme.get(),'light');emit(f.segments[0],'keydown',{key:'ArrowLeft'});assert.equal(f.theme.get(),'system');f.close();
});

test('system follows device appearance without replacing the saved preference; manual mode ignores device changes',()=>{
  const f=fixture({dark:true});let changed=0;f.window.addEventListener('market-themechange',()=>changed++);
  assert.equal(f.theme.get(),'system');assert.equal(f.legacy.dataset.dark,'true');f.media.matches=false;emit(f.media,'change');
  assert.equal(changed,1);assert.equal(f.legacy.dataset.dark,'false');assert.equal(f.segments[2].attributes.get('aria-checked'),'true');assert.deepEqual(f.stored,[]);
  f.theme.set('light');f.media.matches=true;emit(f.media,'change');assert.equal(changed,2);assert.equal(f.legacy.dataset.dark,'false');f.close();
});

test('legacy download-page controls and cross-tab preference updates stay in sync',()=>{
  const f=fixture();emit(f.legacy,'click');assert.equal(f.theme.get(),'dark');assert.equal(f.select.value,'dark');
  f.select.value='light';emit(f.select,'change');assert.equal(f.segments[0].attributes.get('aria-checked'),'true');
  const before=f.stored.length;emit(f.window,'storage',{key:'market-appearance',newValue:'system'});assert.equal(f.theme.get(),'system');assert.equal(f.stored.length,before);
  emit(f.window,'storage',{key:'unrelated',newValue:'dark'});assert.equal(f.theme.get(),'system');f.close();
});

test('blocked storage still changes appearance and disposal removes global menu listeners',()=>{
  const f=fixture({storageBlocked:true,mode:'invalid'});assert.equal(f.theme.get(),'system');f.theme.set('dark');assert.equal(f.theme.get(),'dark');
  emit(f.trigger,'click');f.close();assert.equal(f.panel.hidden,true);emit(f.trigger,'click');assert.equal(f.panel.hidden,true);
  emit(f.window,'storage',{key:'market-appearance',newValue:'light'});assert.equal(f.theme.get(),'dark');
});

function identityFixture() {
  const signIn=new Element(),trigger=new Element(),icon=new Element(),profile=new Element();trigger.append(icon);profile.hidden=true;
  const document=new EventTarget();document.getElementById=id=>({'account-button':signIn,'header-menu-button':trigger,'profile-menu':profile}[id]);document.createElement=()=>new Element();
  Object.assign(globalThis,{document});const visited=[];
  const identity=setupHeaderIdentity({createAvatar:(key,{size})=>{const image=new Element();image.dataset.personAvatar=key;image.width=size;return image;},createUserName:key=>{const label=new Element();label.dataset.personName=key;label.textContent='Cached name';return label;},onProfile:key=>visited.push(key)});
  return{signIn,trigger,icon,profile,identity,visited};
}

test('signed-in avatar is the only header account control and profile is the first menu action',()=>{
  const f=identityFixture();f.identity.render({status:'ready',ownerPubkey:'alice',displayName:'Alice'});
  assert.equal(f.signIn.hidden,true);assert.equal(f.trigger.children.length,1);assert.equal(f.trigger.children[0].dataset.personAvatar,'alice');assert.equal(f.profile.hidden,false);
  const [avatar,copy]=f.profile.children;assert.equal(avatar.width,36);assert.equal(copy.children[0].textContent,'Alice');assert.equal(copy.children[0].dataset.personName,undefined);assert.equal(copy.children[1].textContent,'View profile');assert.deepEqual(f.visited,[]);
  f.profile.onclick();assert.deepEqual(f.visited,['alice']);
});

test('visitor and locked states restore Sign in plus the ellipsis without a stale profile action',()=>{
  const f=identityFixture();f.identity.render({status:'ready',ownerPubkey:'alice'});assert.equal(f.profile.children[1].children[0].dataset.personName,'alice');
  f.identity.render({status:'locked',ownerPubkey:'alice'});assert.equal(f.signIn.hidden,false);assert.deepEqual(f.trigger.children,[f.icon]);assert.equal(f.profile.hidden,true);assert.equal(f.profile.onclick,null);assert.deepEqual(f.visited,[]);
  f.identity.render({status:'signed-out'});assert.equal(f.signIn.hidden,false);assert.deepEqual(f.trigger.children,[f.icon]);assert.equal(f.profile.children.length,0);
});

test('opening a visitor menu skips hidden profile and listings actions',()=>{
  const f=fixture();const hidden=new Element();hidden.hidden=true;f.panel.children.unshift(hidden);hidden.parent=f.panel;
  emit(f.trigger,'click');assert.equal(f.document.activeElement,f.settings);f.close();
});

test('sliding sticky header hides on scroll down, reveals on scroll up, and shows back-to-top when scrolled down',()=>{
  const header=new Element(),menu=new Element(),topButton=new Element(),mapPanel=new Element();
  header.offsetHeight=92;menu.hidden=true;topButton.hidden=true;mapPanel.hidden=true;
  const document=new EventTarget();
  document.documentElement={scrollHeight:4000};
  document.getElementById=id=>({'header-menu':menu,'scroll-top':topButton,'map-panel':mapPanel}[id]??null);
  document.querySelector=selector=>selector==='body > .header'?header:null;
  const scrolls=[];
  const window=new EventTarget();
  window.scrollY=0;window.innerHeight=800;
  window.matchMedia=()=>({matches:false});
  window.scrollTo=options=>scrolls.push(options);
  Object.assign(globalThis,{document,window});
  const sticky=setupStickyHeader();
  assert.equal(header.classes.has('header-stuck'),false);
  assert.equal(header.classes.has('header-hidden'),false);
  assert.equal(topButton.hidden,true);
  // Scrolling down past the header slides it away; past 600px reveals Back to top.
  window.scrollY=300;emit(window,'scroll');
  assert.equal(header.classes.has('header-stuck'),true);
  assert.equal(header.classes.has('header-hidden'),true);
  assert.equal(topButton.hidden,true);
  window.scrollY=750;emit(window,'scroll');
  assert.equal(topButton.hidden,false);
  // Scrolling up reveals the sticky header again.
  window.scrollY=720;emit(window,'scroll');
  assert.equal(header.classes.has('header-hidden'),false);
  // Open menu prevents hiding while scrolling down.
  menu.hidden=false;window.scrollY=900;emit(window,'scroll');
  assert.equal(header.classes.has('header-hidden'),false);
  menu.hidden=true;
  // Open map hides Back to top.
  mapPanel.hidden=false;sticky.sync();assert.equal(topButton.hidden,true);
  mapPanel.hidden=true;sticky.sync();assert.equal(topButton.hidden,false);
  // Clicking Back to top smoothly returns to y=0.
  emit(topButton,'click');
  assert.deepEqual(scrolls,[{top:0,behavior:'smooth'}]);
  window.scrollY=0;emit(window,'scroll');
  assert.equal(header.classes.has('header-stuck'),false);
  assert.equal(header.classes.has('header-hidden'),false);
  assert.equal(topButton.hidden,true);
  sticky.destroy();
});

function stickySearchFixture({ stacked = false, headerHeight = 92, searchTop = 112, searchHeight = 60, canSearch = () => true } = {}) {
  const header = new Element(), menu = new Element(), topButton = new Element(), mapPanel = new Element();
  const headerForm = new Element(), headerInput = new Element(), headerRun = new Element();
  const mainSearchRow = new Element(), mainInput = new Element(), mainRun = new Element();
  header.offsetHeight = headerHeight;
  headerForm.offsetHeight = 56;
  headerForm.hidden = true;
  headerForm.append(headerInput, headerRun);
  headerInput.value = ''; headerInput.placeholder = 'Search listings';
  mainInput.value = ''; mainInput.placeholder = 'Describe what you’re looking for';
  mainRun.disabled = false;
  menu.hidden = true; topButton.hidden = true; mapPanel.hidden = true;
  let routeSearchHeight = searchHeight;
  const window = new EventTarget();
  window.scrollY = 0; window.innerHeight = 800;
  window.matchMedia = query => ({ matches: stacked && query.includes('max-width') });
  window.scrollTo = () => {};
  mainSearchRow.getBoundingClientRect = () => ({
    top: searchTop - window.scrollY,
    bottom: routeSearchHeight > 0 ? searchTop + routeSearchHeight - window.scrollY : 0,
    height: routeSearchHeight,
  });
  const document = new EventTarget();
  document.activeElement = null;
  document.documentElement = { scrollHeight: 4000 };
  document.getElementById = id => ({
    'header-menu': menu,
    'scroll-top': topButton,
    'map-panel': mapPanel,
    'header-search-form': headerForm,
    'header-search': headerInput,
    'header-search-run': headerRun,
    'search': mainInput,
    'search-run': mainRun,
  }[id] ?? null);
  document.querySelector = selector => selector === 'body > .header' ? header : selector === '.search-row' ? mainSearchRow : null;
  Object.assign(globalThis, { document, window });
  const sticky = setupStickyHeader({ canSearch });
  return {
    header, headerForm, headerInput, headerRun, mainInput, mainRun, mainSearchRow, document, window, sticky,
    setSearchHeight(h) { routeSearchHeight = h; },
  };
}

test('upscroll topbar shows synced search after hero search scrolls off, hides when hero returns, and submits cleanly', async () => {
  let allowSearch = true;
  const f = stickySearchFixture({ canSearch: () => allowSearch });
  // Hidden at top of page and synced with main search placeholder.
  assert.equal(f.headerForm.hidden, true);
  assert.equal(f.header.classes.has('header-with-search'), false);
  assert.equal(f.headerInput.placeholder, 'Describe what you’re looking for');

  // Scrolling down past the header hides the topbar without flashing header search first.
  f.window.scrollY = 80; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), false);
  assert.equal(f.headerForm.hidden, true);
  f.window.scrollY = 120; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), true);
  assert.equal(f.headerForm.hidden, true);

  // Scrolling further down and then scrolling up reveals the topbar WITH search.
  f.window.scrollY = 600; emit(f.window, 'scroll');
  assert.equal(f.headerForm.hidden, true);
  f.window.scrollY = 560; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), false);
  assert.equal(f.header.classes.has('header-with-search'), true);
  assert.equal(f.headerForm.hidden, false);

  // Typing in header search syncs to #search and dispatches input; submitting runs #search-run.
  const mainInputs = [];
  let submitted = 0;
  f.mainInput.addEventListener('input', () => mainInputs.push(f.mainInput.value));
  f.mainRun.onclick = () => { submitted++; };
  f.headerInput.focus();
  f.headerInput.value = 'espresso';
  emit(f.headerInput, 'input');
  assert.equal(f.mainInput.value, 'espresso');
  assert.deepEqual(mainInputs, ['espresso']);

  // While focused in header search, scrolling down does not hide the topbar.
  f.window.scrollY = 700; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), false);
  assert.equal(f.headerForm.hidden, false);

  const submitEvent = emit(f.headerForm, 'submit');
  assert.equal(submitEvent.defaultPrevented, true);
  assert.equal(submitted, 1);
  assert.equal(f.document.activeElement, null);

  // Typing in main search syncs back to header search.
  f.mainInput.value = 'grinder';
  emit(f.mainInput, 'input');
  assert.equal(f.headerInput.value, 'grinder');

  // Scrolling back up until hero .search-row emerges hides header search (no duplicate bar).
  f.window.scrollY = 120; emit(f.window, 'scroll');
  assert.equal(f.headerForm.hidden, false);
  f.window.scrollY = 50; emit(f.window, 'scroll');
  assert.equal(f.headerForm.hidden, true);
  assert.equal(f.header.classes.has('header-with-search'), false);

  // Leaving search-capable routes immediately hides header search via sync().
  f.window.scrollY = 500; emit(f.window, 'scroll');
  f.window.scrollY = 460; emit(f.window, 'scroll');
  assert.equal(f.headerForm.hidden, false);
  allowSearch = false;
  f.sticky.sync();
  assert.equal(f.headerForm.hidden, true);
  assert.equal(f.header.classes.has('header-with-search'), false);
  f.sticky.destroy();
});

test('stacked mobile upscroll search sets backdrop height, hands off cleanly at top, and works on mobile listing pages', async () => {
  const f = stickySearchFixture({ stacked: true, headerHeight: 138, searchTop: 146, searchHeight: 52 });
  f.window.scrollY = 400; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), true);
  assert.equal(f.headerForm.hidden, true);

  // Upscroll reveals attached search row and publishes its height for the unified backdrop.
  f.window.scrollY = 360; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), false);
  assert.equal(f.headerForm.hidden, false);
  assert.equal(f.header.style.props.get('--header-search-height'), '56px');

  // On mobile, hero search stays covered behind the attached topbar until y <= 8, then hands off seamlessly.
  f.window.scrollY = 40; emit(f.window, 'scroll');
  assert.equal(f.headerForm.hidden, false);
  f.window.scrollY = 4; emit(f.window, 'scroll');
  assert.equal(f.headerForm.hidden, true);

  // Mobile listing page has no rendered .search-row (height 0), yet still gets search in the upscroll topbar.
  f.setSearchHeight(0);
  f.sticky.sync();
  assert.equal(f.headerForm.hidden, true);
  f.window.scrollY = 400; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), true);
  f.window.scrollY = 360; emit(f.window, 'scroll');
  assert.equal(f.header.classes.has('header-hidden'), false);
  assert.equal(f.headerForm.hidden, false);
  f.window.scrollY = 0; emit(f.window, 'scroll');
  assert.equal(f.headerForm.hidden, true);
  f.sticky.destroy();
});
