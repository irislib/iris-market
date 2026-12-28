import test from 'node:test';
import assert from 'node:assert/strict';
import {window} from './support/dom.mjs';
import {flushSync} from 'svelte';
import {SvelteMap, SvelteSet} from 'svelte/reactivity';
import {createCard, disposeCard} from '../src/listing-card/card.ts';

const copied=[];
Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>copied.push(text)},configurable:true});
// Assertions follow clicks directly, so apply Svelte's updates synchronously.
const nativeClick=HTMLElement.prototype.click;
HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
const {renderListingPage}=await import('../src/listing-page.ts');
const {imageUrl}=await import('../src/media.ts');
const {art}=await import('../src/art.ts');

const all=node=>[node,...node.querySelectorAll('*')];
const find=(node,text)=>all(node).filter(element=>element.textContent.trim()===text).at(-1);
const listing={title:'Oak desk',side:'offer',category:'home',price:'95',currency:'EUR',location:'Helsinki',description:'Solid oak.',author:'1'.repeat(64),id:'desk',imageUrl:'https://photos.example/desk.gif'};
const priceNode=(_listing,className)=>{const price=document.createElement('p');price.className=className;price.textContent='€95';return price;};
const options={priceNode,authorRow:()=>{const row=document.createElement('span');row.textContent='Seller';return row;}};
const render=(item,extra={})=>{const root=renderListingPage(item,{...options,...extra});document.body.replaceChildren(root);return root;};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));

test('public raw event is collapsed, inert and copies only original wire fields',async()=>{
  const wire={id:'a'.repeat(64),pubkey:listing.author,created_at:123,kind:30402,tags:[['d','desk'],['title','<img onerror=alert(1)>']],content:'</code><script>alert(1)</script>',sig:'b'.repeat(128)};
  const root=render({...listing,rawEvent:{...wire,privateState:'never export'}});
  const details=root.querySelector('details');assert(details);assert.equal(details.open,false);assert.equal(root.lastElementChild===details,true);
  assert.equal(details.querySelector('summary').textContent,'Public data');
  const code=root.querySelector('code');assert.deepEqual(JSON.parse(code.textContent),wire);assert(!code.textContent.includes('privateState'));
  assert.equal(root.querySelector('script'),null,'Listing event text must never be interpreted as markup');
  assert.equal(root.querySelector('[onerror]'),null);
  find(root,'Copy data').click();await tick();assert.deepEqual(JSON.parse(copied.at(-1)),wire);
  flushSync();assert.equal(root.querySelector('[role=status]').textContent,'Copied');
});

test('drafts, sample listings and records without a wire event have no raw-event controls',()=>{
  for(const extra of [{},{isPreview:true},{draftPreview:true}]){
    const item=Object.keys(extra).length?{...listing,rawEvent:{content:'sample'}}:listing;
    assert.equal(render(item,extra).querySelector('details'),null);
  }
});

test('every photo is shown once, with one button each',async()=>{
  const {morePhotos}=await import('../src/photos.ts');
  const first=listing.imageUrl,second='https://photos.example/2.jpg';
  const photos=morePhotos([['image',first],['image',second],['image',second],['image','http://photos.example/plain.jpg'],['image','javascript:alert(1)'],['title','x']],first);
  assert.deepEqual(photos,[second]);
  const root=render({...listing,photos,description:`Solid oak.\n\n![front](${first})\n\n![side](${second})\n\n![other](https://photos.example/3.jpg)`});
  assert.equal(root.querySelectorAll('.detail-photo-strip .detail-media').length,2);
  const buttons=[...root.querySelectorAll('.detail-thumbnails button')];
  assert.deepEqual(buttons.map(button=>button.getAttribute('aria-label')),['Photo 1 of 2','Photo 2 of 2']);
  assert.deepEqual([...root.querySelectorAll('.detail-description img')].map(image=>image.alt),['other'],'photos are not repeated in the text');
  buttons[1].click();assert.equal(buttons[1].getAttribute('aria-pressed'),'true');
  assert.equal(render(listing).querySelector('.detail-thumbnails'),null,'one photo needs no strip');
});

test('a photo opens in full size, with the others next to it, and the page stays on the last one',async()=>{
  const photos=['https://photos.example/2.jpg','https://photos.example/3.jpg'],root=render({...listing,photos}),view=()=>document.querySelector('dialog.photo-view');
  const open=[...root.querySelectorAll('.detail-open')];assert.equal(open.length,3);
  assert.equal(document.querySelector('dialog.photo-view'),null,'nothing large loads before that');
  open[1].click();for(let i=0;i<50&&!view();i++)await tick();
  const count=()=>view().querySelector('.photo-count').textContent,label=text=>view().querySelector(`[aria-label="${text}"]`),large=()=>view().querySelector('.photo-place img:last-child');
  assert.match(count(),/2 \/ 3/);assert.equal(large().src,imageUrl(photos[0],{width:1600}));
  label('Next photo').click();assert.match(count(),/3 \/ 3/);assert.equal(large().src,imageUrl(photos[1],{width:1600}));assert.equal(label('Next photo').disabled,true);
  label('Close').click();await tick();await tick();assert.equal(view(),null);
  assert.equal(root.querySelectorAll('.detail-thumbnails button')[2].getAttribute('aria-pressed'),'true');
  const single=render(listing);single.querySelector('.detail-open').click();for(let i=0;i<50&&!view();i++)await tick();
  assert.equal(label('Next photo'),null,'one photo has nothing to go to');label('Close').click();await tick();
  assert.equal(render({...listing,imageUrl:undefined}).querySelector('.detail-open'),null,'artwork is not a photo');
});

test('images start still; only explicit original/pause actions change their source',()=>{
  const root=render(listing),image=root.querySelector('img'),button=root.querySelector('.image-original-toggle');
  assert.equal(image.src,imageUrl(listing.imageUrl,{width:1200,static:true}));assert(button);assert.equal(button.getAttribute('aria-label'),'Show original image');
  button.click();assert.equal(image.src,imageUrl(listing.imageUrl,{width:1200}));assert.equal(button.getAttribute('aria-pressed'),'true');assert.equal(button.getAttribute('aria-label'),'Pause image');
  button.click();assert.equal(image.src,imageUrl(listing.imageUrl,{width:1200,static:true}));assert.equal(button.getAttribute('aria-pressed'),'false');
  image.onerror();assert.match(image.src,/\/f:png\//,'retry remains a static proxy request');image.onerror();assert.equal(image.src,art(listing),'a failed still cannot silently fetch the original');
});

test('a failed original falls back to artwork and resets the control',()=>{
  const root=render(listing),image=root.querySelector('img'),button=root.querySelector('.image-original-toggle');
  button.click();image.onerror();flushSync();
  assert.equal(image.src,art(listing));assert.equal(button.getAttribute('aria-pressed'),'false');
});

test('missing images have no original control and draft raster blobs remain local',()=>{
  for(const [name,moves] of [['photo.jpg',false],['photo.png',false],['photo.webp',false],['image',false],['gif/photo.jpg',false],['loop.gif',true],['loop.GIF?w=9',true]])
    assert.equal(!!render({...listing,imageUrl:'https://example.com/'+name}).querySelector('.image-original-toggle'),moves,name);
  assert.equal(render({...listing,imageUrl:'javascript:alert(1)'}).querySelector('.image-original-toggle'),null);
  const draft=render(listing,{draftPreview:true,localImage:'blob:local-photo'});assert.equal(draft.querySelector('img').getAttribute('src'),'blob:local-photo');assert.equal(draft.querySelector('button'),null);
});

test('proxy-off hero pauses on the shared canvas and fetches an animated original only after selecting it',()=>{
  window.localStorage.setItem('iris-market-image-settings',JSON.stringify({useProxy:false}));
  try {
    const root=render(listing),canvas=root.querySelector('canvas'),image=root.querySelector('img'),button=root.querySelector('.image-original-toggle');
    assert(canvas);assert.equal(canvas.getAttribute('aria-label'),listing.title);assert.equal(canvas.hidden,false);assert.equal(image.hidden,true);assert.equal(image.getAttribute('src'),null);
    button.click();assert.equal(canvas.hidden,true);assert.equal(image.hidden,false);assert.equal(image.src,listing.imageUrl);
    button.click();assert.equal(canvas.hidden,false);assert.equal(image.hidden,true);assert.equal(button.getAttribute('aria-pressed'),'false');
  } finally {window.localStorage.clear();}
});

test('details and draft previews show relative expiry while Never adds no expiry label',t=>{
  const now=1_700_000_000;t.mock.method(Date,'now',()=>now*1000);
  for(const draftPreview of [false,true]) {
    const time=[...render({...listing,expiration:now+604800},{draftPreview}).querySelectorAll('time')].at(-1);
    assert.equal(time.textContent,'Expires in 1 week');assert.equal(time.dateTime,new Date((now+604800)*1000).toISOString());
  }
  assert.equal(all(render(listing)).some(node=>node.textContent?.startsWith('Expires')),false);
});

test('owners edit instead of buying; buyers respond to requests; saving reports state',()=>{
  const calls=[];
  const buyer=render({...listing,side:'request'},{onBuy:()=>calls.push('buy'),onSave:()=>calls.push('save'),saved:true});
  find(buyer,'Respond').click();const save=find(buyer,'♥ Saved');assert.equal(save.getAttribute('aria-pressed'),'true');save.click();
  const own=render(listing,{owner:listing.author,onEdit:()=>calls.push('edit')});
  assert.equal(find(own,'Buy'),undefined);find(own,'Edit listing').click();
  assert.deepEqual(calls,['buy','save','edit']);
  const order=['eyebrow','H1','detail-price','detail-place','SPAN','listing-dates','detail-actions','detail-description'];
  const copy=[...render(listing).querySelector('.detail-copy').children].filter(node=>!node.hidden||node.tagName!=='SPAN');
  assert.deepEqual(copy.map(node=>order.find(name=>node.tagName===name||node.classList.contains(name))).filter(Boolean),['eyebrow','H1','detail-price','detail-place','SPAN','detail-actions','detail-description']);
});

test('bitcoin quotes without photos are quote-only; failed closes stay retryable; external orders list terms',async()=>{
  const escrow={trade:'bitcoin_fiat',sats:12000,method:'sepa'};
  const root=render({...listing,imageUrl:undefined,escrow},{owner:listing.author,onClose:async()=>{throw Error('Relay refused');}});
  assert.equal(root.className,'detail-layout detail-quote-only');assert.equal(root.querySelector('.detail-media').hidden,true);
  assert.equal(root.querySelector('.eyebrow').textContent,'Selling bitcoin');
  const close=root.querySelector('.account-option button');close.click();assert.equal(close.disabled,true);
  await tick();flushSync();assert.equal(root.querySelector('[role=alert]').textContent,'Relay refused');assert.equal(close.disabled,false);
  const order=render({...listing,imageUrl:undefined,externalOrder:{platform:'Peach',methods:'SEPA',layer:'onchain',quantity:5000,premium:null}});
  assert.deepEqual([...order.querySelectorAll('dt')].map(node=>node.textContent),['Payment method','Settlement','Bitcoin amount']);
  assert.equal(order.querySelector('.detail-place'),null);assert.equal(order.querySelector('.detail-description'),null);assert.equal(find(order,'Buy'),undefined);
});

test('a seller can mark any own listing as unavailable, and nobody else can',async()=>{
  const closed=[],root=render(listing,{owner:listing.author,onClose:async value=>{closed.push(value.id);}});
  assert.match(root.textContent,/People can no longer order it\. Orders you already have stay open\./);
  root.querySelector('.account-option button').click();await tick();assert.deepEqual(closed,[listing.id]);
  assert.equal(render(listing,{owner:'b'.repeat(64),onClose:async()=>{}}).querySelector('.account-option'),null);
});

test('card and detail hearts stay in sync and preserve the open photo', () => {
  const saved = new SvelteSet();
  const toggle = () => saved.has(listing.id) ? saved.delete(listing.id) : saved.add(listing.id);
  const detail = renderListingPage(listing, {
    ...options, get saved() { return saved.has(listing.id); }, onSave: toggle,
  });
  const card = createCard(listing, {
    saved: id => saved.has(id), save: toggle, hidden: () => false, preview: () => true,
    href: () => '#desk', price: () => ({primary:'€95'}), quote: () => undefined,
    photo: () => document.createElement('img'),
  });
  document.body.replaceChildren(card, detail);
  const heart = card.querySelector('.save-button'), detailHeart = find(detail, '♡ Save');
  const photo = detail.querySelector('img'), original = detail.querySelector('.image-original-toggle');
  original.click();
  heart.click();
  assert.equal(detailHeart.textContent, '♥ Saved');
  assert.equal(heart.getAttribute('aria-label'), 'Unsave Oak desk');
  detailHeart.click();
  assert.equal(heart.getAttribute('aria-pressed'), 'false');
  assert.equal(detailHeart.getAttribute('aria-pressed'), 'false');
  assert.equal(detail.querySelector('img'), photo);
  assert.equal(original.getAttribute('aria-pressed'), 'true');
  disposeCard(card);
});

test('card price and hidden menu update in place without recreating the photo element', () => {
  const signals = new SvelteMap([['price', 0], ['hidden', 0]]);
  let primary = '€95', isHidden = false;
  const img = document.createElement('img');
  const card = createCard(listing, {
    saved: () => false, save: () => {}, toggleHidden: () => {},
    hidden: () => { signals.get('hidden'); return isHidden; },
    preview: () => true, href: () => '#desk',
    price: () => { signals.get('price'); return { primary }; },
    quote: () => undefined, photo: () => img, author: () => document.createElement('span'),
  });
  document.body.replaceChildren(card);
  flushSync();
  assert.equal(card.querySelector('.card-price').textContent, '€95');
  assert.equal(card.querySelector('.listing-menu-panel button').textContent, 'Hide listing');
  primary = '$104'; signals.set('price', 1); flushSync();
  assert.equal(card.querySelector('.card-price').textContent, '$104');
  assert.equal(card.querySelector('img'), img);
  isHidden = true; signals.set('hidden', 1); flushSync();
  assert.equal(card.querySelector('.listing-menu-panel button').textContent, 'Show listing');
  assert.equal(card.querySelector('img'), img);
  disposeCard(card);
});

test('available goods offers say a protected payment is possible, including before sign-in',()=>{
  const item={...listing,escrow:{trade:'goods'}},shown=root=>/Protected payment available/.test(root.textContent);
  assert(shown(render(item,{})));
  for(const extra of [{isPreview:true},{owner:item.author},{draftPreview:true}])assert(!shown(render(item,extra)));
  for(const patch of [{side:'request'},{status:'sold'},{expiration:1},{escrow:undefined}])assert(!shown(render({...item,...patch},{})));
  assert.match(render(item,{}).textContent,/stays locked until you have your order/);
  assert.match(render({...item,category:'transport'},{}).textContent,/stays locked until the job is done/,'a ride or delivery has no order to receive');
});

test('whoever posted a listing sees that it offers protected payment',()=>{
  const item={...listing,escrow:{trade:'goods'}},own={owner:listing.author},text=patch=>render({...item,...patch},own).textContent;
  assert.match(text({}),/You offer protected payment\. The buyer’s money is locked before you hand anything over/);
  assert.match(text({category:'transport'}),/The customer’s money is locked before you start/);
  assert.match(text({side:'request'}),/Your money stays locked until you have your order/);
  for(const patch of [{status:'sold'},{escrow:undefined}])assert.doesNotMatch(text(patch),/protected payment/i);
});

test('variable listings display option chips and select the chosen variation',()=>{
  const small={...listing,id:'hoodie-s',title:'Hoodie - S'};
  const large={...listing,id:'hoodie-l',title:'Hoodie - L'};
  let selected;
  const root=render(small,{
    variations:[{listing:small,label:'S / Black'},{listing:large,label:'L / Black'}],
    onSelectVariation:value=>{selected=value;},
  });
  const sButton=find(root,'S / Black'),lButton=find(root,'L / Black');
  assert.equal(sButton.getAttribute('aria-pressed'),'true');
  assert.equal(lButton.getAttribute('aria-pressed'),'false');
  lButton.click();
  assert.equal(selected,large);
});
