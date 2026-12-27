(() => {
  'use strict';
  const E=globalThis.IrisEscrow;
  const node=(name,text,cls)=>{const el=document.createElement(name);if(text!=null)el.textContent=String(text);if(cls)el.className=cls;return el;};
  const caption=s=>node('p',s,'esc-caption');
  /** Apps pass the person's own locale; a web page already knows it. */
  let locale;
  const inSatsText=(value,test)=>Number(value).toLocaleString(locale)+(test?' test sat':' sat')+(Number(value)===1?'':'s');
  const amount=(s,m)=>inSatsText(s,E.isTestMint(m));
  const fiatPayment=f=>f.price+' '+f.currency+(f.method==='cash'?' in cash':' by bank transfer');
  const money=(value,currency)=>{try{return value.toLocaleString(locale,{style:'currency',currency});}catch{return Number(value.toFixed(2)).toLocaleString(locale)+' '+currency;}};
  /** What a provider asks in their public service. Nothing when they left the price open. */
  const asks=p=>{
    const price=Number(p?.price), sats=/^(?:TEST)?SATS?$/i.test(p?.currency||'');
    if(!p?.price || !Number.isFinite(price))return '';
    return price<=0?'Free':sats?inSatsText(price,/^TEST/i.test(p.currency)):money(price,p.currency);
  };
  const day=at=>new Date(at*1000).toLocaleDateString(locale,{day:'numeric',month:'long',year:'numeric'});
  const RETRY=15000, LONGEST=600000;
  /** The mint did not answer, or answers this connection no more for a while. */
  const unanswered=text=>/\b(?:403|429|50[234])\b|rate.?limit|limiting requests|too many requests|failed to fetch|load failed|network ?error|error sending request|could not reach the payment service|timed? ?out/i.test(text||'');
  const supportedLocale=tag=>{try{return Intl.getCanonicalLocales(tag||[])[0];}catch{return undefined;}};
  function field(label,control){const l=node('label',label,'esc-field');l.append(control);return l;}
  const row=(label,value)=>{const el=node('div',null,'esc-row');el.append(node('span',label),node('strong',value));return el;};
  /** Photos travel as links that hold their own key, as in private messages. */
  const PHOTO=/(?:htree:\/\/|nhash:\/\/)?(nhash1[a-z0-9]{50,400})\/[^\s]{1,600}?\.(?:jpe?g|png|webp|gif)(?=\s|$)/gi, MAX_PHOTOS=4;
  function withPhotos(message){const photos=[];const text=message.replace(PHOTO,(_,id)=>{photos.push(id);return '';});return {photos,text:photos.length?text.trim():message};}
  /** `inline` leaves out what the order page around it already shows. */
  function mount(host,api,selection,{inline=false,reveal=el=>el.scrollIntoView?.({block:'nearest',behavior:globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'})}={}){
    const order=selection.order;
    const draft={amount:'',mint:'',provider:order?.provider||'',query:'',changing:!!order?.choose};
    const pendingTradeId=selection.trade_id||E.uid();
    const open={talk:false,trouble:false,details:false};
    let savedOrderId, comment='', pendingComment, reason='', wrong='', directory, directoryChecked=false, looked=false, looking=false;
    let id=selection.trade_id, listingId=selection.listing_id, context, fee, pending=false, disposed=false, epoch=0, prompt='', lastState='', error='', shown='';
    /** Photos chosen here but not sent, and the ones already opened. */
    const chosen={talk:[],trouble:[]}, opened=new Map(), large=new Set();
    // What this screen has already checked, so automatic steps do not repeat themselves.
    const seen={}; let auto={busy:false,error:'',at:0};
    /** A device asks for its share only after it has checked the money, so an earlier check counts too. */
    const confirmed=t=>!!seen.token||t.d.beneficiary===context.owner&&!!t.payouts.release;
    const checked=()=>{if(disposed)throw Error('This trade has closed.');};
    /** The app keeps what somebody writes here, until it is sent. */
    let keptWords='';
    const keepWords=()=>{const words=JSON.stringify({wrong,comment});if(!id||words===keptWords)return;keptWords=words;void api('keepWords',{trade_id:id,wrong,comment}).catch(()=>{});};
    async function recallWords(t){
      if(seen.words)return;
      const kept=await call('words',{trade_id:t.id}).catch(()=>null);if(seen.words)return;
      seen.words=true;
      if(!wrong&&typeof kept?.wrong==='string'&&kept.wrong){wrong=kept.wrong;open.trouble=true;}
      if(!comment&&typeof kept?.comment==='string'&&kept.comment){comment=kept.comment;open.talk=true;}
      keptWords=JSON.stringify({wrong,comment});
    }
    const call=async(method,args={})=>{checked();const answer=await api(method,args);checked();return answer;};
    const suggested=()=>{const p=context.defaultProvider||globalThis.IrisEscrowDefault;return p && /^[0-9a-f]{64}$/.test(p.profile)?p:null;};
    const person=p=>p===suggested()?.profile ? suggested().name : context.names?.[p] || context.contacts.find(c=>c.id===p)?.name || p.slice(0,10)+'…'+p.slice(-4);
    /** Asking for help is not the same as getting it: the provider is at work once they have written something. */
    const helping=t=>person(t.d.provider)+(t.messages.some(m=>m.author===t.d.provider)?' is looking into this':' has been asked for help');
    const notice=p=>p===suggested()?.profile && suggested().notice ? caption(suggested().notice) : null;
    function button(label,action,secondary=false){const b=node('button',label,secondary?'esc-secondary'+(secondary==='quiet'?' esc-quiet':''):'esc-primary');b.type='button';b.disabled=pending;b.onclick=()=>run(action);return b;}
    async function run(action){if(pending||disposed)return;pending=true;error='';host.querySelectorAll('button').forEach(b=>b.disabled=true);
      try{await action();}catch(e){error=e?.message||'This action could not be completed.';}
      finally{pending=false;keepWords();if(!disposed)await render(true);}
    }
    function walletButton(label='Open wallet',needed){const b=node('button',label,'esc-primary');b.type='button';b.onclick=()=>void call('openWallet',needed).catch(()=>{});return b;}
    function problem(parent,text){
      if(!text)return;const note=node('p',text,'esc-error');note.setAttribute('role','alert');parent.append(note);
      // A missing or locked wallet is a step, not a dead end.
      if(/Open Wallet/.test(text))parent.append(walletButton());
    }
    function panel(title,copy,cls=''){const section=node('section',null,'esc-panel '+cls);section.append(node('h3',title));if(copy)section.append(caption(copy));return section;}
    function heading(title){const h=node('header');h.append(node('p','Protected payment','esc-eyebrow'),node('h2',title));return h;}
    function fold(name,title){const box=node('details',null,'esc-panel');box.open=open[name];box.ontoggle=()=>{open[name]=box.open;newest(box);};box.append(node('summary',title));return box;}
    /** The shared chat shows its newest message, unless the reader has scrolled up to an earlier one. */
    let readAt=null;
    function newest(view){const log=view.querySelector('.esc-log');if(!log)return;log.scrollTop=readAt??log.scrollHeight;log.onscroll=()=>{readAt=log.scrollTop+log.clientHeight<log.scrollHeight-40?log.scrollTop:null;};}
    /** Money and refusals always take two taps, with the consequence spelled out in between. */
    function ask(parent,key,{label,question,confirm,action,secondary=false,back='Go back'}){
      if(prompt!==key){parent.append(button(label,async()=>{prompt=key;},secondary));return;}
      const box=node('div',null,'esc-confirm');box.append(node('p',question),button(confirm,async()=>{await action();prompt='';}),button(back,async()=>{prompt='';},true));parent.append(box);
    }
    async function state(){
      context=await call('context');locale=supportedLocale(context.locale);if(!context.enabled||!context.owner)throw Error('Sign in to use this trade.');
      if(!id)return null;
      const trade=await E.project(await call('records',{trade_id:id}),id,context.owner);
      if(!trade && order?.resume && context.allowFunding!==false)return null;
      if(!trade)throw Error('The private invitation has not reached this device yet.');
      return trade;
    }
    async function findProviders(){directory=await call('discoverProviders',{listing_id:listingId});directoryChecked=true;}
    /** A trip or delivery job has no goods to hand over. */
    const words=t=>(goods,trip)=>t.trip?trip:goods;
    async function start(){
      const l=await call('listing',{id:listingId});
      if(l.escrow_candidates?.length || directory){
        const people=new Map(context.contacts.map(p=>[p.id,p]));
        for(const entry of [...(l.escrow_candidates||[]),...(directory||[])]){
          const known=people.get(entry.id);
          people.set(entry.id,{...known,...entry,name:entry.name==='Unnamed user' && known?.name?known.name:entry.name});
        }
        context.contacts=[...people.values()];
      }
      const fixed=!!(order?.resume || savedOrderId), testMoney=E.isTestCurrency(l.currency);
      const inSats=testMoney || ['SAT','SATS'].includes(l.currency?.toUpperCase());
      // Somebody who said no, or never answered, is not offered for the same order again.
      const iris=[suggested()].find(p=>p && p.profile!==order?.without);
      if(!draft.provider && !draft.changing && iris && iris.profile!==context.owner && iris.profile!==l.author)draft.provider=iris.profile;
      // Someone who must choose, or asked to, gets the list at once.
      if(!looked && !fixed && (order?.choose||!iris)){
        looked=looking=true;
        void findProviders().catch(()=>{}).then(()=>{looking=false;if(!disposed&&!id)return render(true);});
      }
      const form=node('form',null,'esc-panel');if(!inline)form.append(heading(l.title));
      const bitcoin=l.escrow?.trade==='bitcoin_fiat';
      const fiat=bitcoin?fiatPayment({price:l.price,currency:l.currency,method:l.escrow.method}):'';
      // Whoever wants to buy pays, also when the other person starts.
      const wanted=l.side==='request'&&!bitcoin;
      const other=person(l.author), how=node('ol',null,'esc-how');
      for(const line of bitcoin
        ? l.side==='offer' ? [other+' locks the bitcoin.','You pay '+fiat+'.','They release the bitcoin to you.'] : ['You lock the bitcoin.',other+' pays you '+fiat+'.','You release the bitcoin to them.']
        : wanted ? [other+' pays, and the money is locked.','You hand over what they asked for.',other+' releases the money to you.']
        : ['You pay, and the money is locked.',l.trip?'The job is done.':'You get your order.','You release the money to '+other+'.'])how.append(node('li',line));
      form.append(how,caption('If something goes wrong, an escrow provider helps you settle it. If nobody settles it within '+E.REFUND_DAYS+' days, '+(wanted||bitcoin&&l.side==='offer'?other:'you')+' can take the '+(bitcoin?'bitcoin':'money')+' back.'));
      const cost=E.orderCost(l,order);
      // Nobody sends an order at a price they have not seen, so every change since this form opened is named.
      const price=x=>x.price+' '+x.currency, costs=x=>[price(x),x.delivery?.price,x.delivery?.currency].join(' ');
      const named=x=>!(Number(x.price)>0)?price(x):inSats?inSatsText(x.price,testMoney):money(Number(x.price),x.currency);
      draft.opened??=l;
      const changed=costs(draft.opened)===costs(l)?'':other+(price(draft.opened)!==price(l)?' changed the price from '+named(draft.opened)+' to '+named(l):' changed the delivery cost')+'. Check it before you send.';
      if(order&&order.quantity>1)form.append(row('Quantity',String(order.quantity)));
      if(!bitcoin&&cost.delivery!==undefined)form.append(row('Delivery',!(Number(cost.delivery)>0)?'Free':inSats?inSatsText(cost.delivery,testMoney):money(Number(cost.delivery),l.currency)));
      const sats=node('input');sats.type='number';sats.inputMode='numeric';sats.min='1';sats.max='1000000000000';sats.step='1';sats.required=true;
      let known=false;
      if(bitcoin){sats.value=String(l.escrow.sats);known=true;}
      // Other currencies use the app's rate. Only without one do the two people agree on the amount themselves.
      else if(cost.sats&&(inSats||order)&&!wanted){sats.value=String(cost.sats);known=true;}
      // A budget is where the talk starts, so whoever sells can ask for what the two agreed on.
      else if(wanted&&cost.sats)sats.value=String(cost.sats);
      if(!known && draft.amount)sats.value=draft.amount;
      const mints=E.mintsFor(context,l);
      const mint=node('select');for(const url of mints){const option=node('option',new URL(url).hostname);option.value=url;mint.append(option);}
      mint.value=draft.mint && [...mint.options].some(o=>o.value===draft.mint)?draft.mint:E.mintFor(context,l,Number(sats.value))||'';
      if(known)form.append(row(bitcoin?'Bitcoin amount':wanted?'You get':'You pay',inSatsText(sats.value,testMoney)));
      else{
        form.append(field((order?'Order total in ':wanted?'You get, in ':'Amount in ')+(testMoney?'test sats':'sats'),sats));
        if(wanted&&Number(l.price)>0){
          form.append(caption('Their budget is '+named(l)+'. Enter the price you two agreed on.'));
          // Nobody counts in sats, so what was typed is shown in the money of the budget.
          if(!inSats&&cost.sats){
            const worth=caption(''), show=()=>{worth.textContent=Number(sats.value)>0?'About '+money(Number(sats.value)/cost.sats*cost.price,l.currency)+' at today’s rate.':'';};
            worth.setAttribute('aria-live','polite');sats.addEventListener('input',show);show();form.append(worth);
          }
        }
        if(order&&Number(l.price)>0)form.append(caption('Today’s exchange rate isn’t available. Agree with '+other+' how many sats '+money(cost.price,l.currency)+' is. They check it before they accept.'));
        else if(order)form.append(caption('This has no fixed price. Agree on one with '+other+' in messages first, then enter it here.'));
      }
      if(known&&!inSats&&!bitcoin)form.append(caption(money(cost.price,l.currency)+' at today’s rate.'));
      const chooser=node('section',null,'esc-provider');
      const search=node('input');search.type='search';search.placeholder='Name or profile address';search.value=draft.query;search.autocomplete='off';search.autocapitalize='none';search.spellcheck=false;
      const matches=node('div',null,'esc-results'), status=caption('');
      const submit=node('button',order?'Send order request':'Send invitation','esc-primary');submit.type='submit';
      const choose=key=>{draft.provider=key;draft.changing=!key;refresh();};
      // The key is noise until two people use the same name.
      const called=p=>p.name.trim().toLowerCase();
      const pick=(p,badges,shown)=>{
        const b=node('button',null,'esc-person'), same=shown.some(other=>other.id!==p.id&&called(other)===called(p));b.type='button';b.title=p.id;b.append(node('strong',p.name));
        const about=[...badges,same&&p.id.slice(0,10)+'…'+p.id.slice(-6)].filter(Boolean).join(' · ');if(about)b.append(caption(about));
        b.onclick=()=>choose(p.id);return b;
      };
      function refresh(){
        chooser.replaceChildren(node('h3','Escrow provider'));
        const key=draft.provider;submit.disabled=pending||!key||!mint.value;
        if(key){
          const line=node('div',null,'esc-chosen'), name=node('strong',person(key));name.title=key;line.append(name);
          if(!fixed){const change=node('button','Change','esc-link');change.type='button';change.onclick=()=>{choose('');search.focus();};line.append(change);}
          const entry=context.contacts.find(c=>c.id===key), price=asks(entry?.asks);
          chooser.append(line);
          if(price)chooser.append(row('Their price',price));
          if(price && price!=='Free')chooser.append(caption('Their price isn’t part of this payment. Agree in messages who pays it.'));
          chooser.append(notice(key)||caption(entry?.mutual?'You both follow this provider.':'Choose someone you both trust. A provider and '+(wanted?'buyer':'seller')+' working together could take the money.'));
          return;
        }
        matches.replaceChildren();
        const value=search.value.trim(), results=E.candidates(context.contacts,context.owner,l.author,value).filter(p=>p.id!==iris?.profile && p.id!==order?.without);
        const shown=[...(iris?[{id:iris.profile,name:iris.name}]:[]),...results];
        if(iris && !value && iris.profile!==context.owner && iris.profile!==l.author)matches.append(pick(shown[0],['Suggested'],shown));
        for(const p of results.slice(0,8))matches.append(pick(p,[p.advertised&&['Offers escrow',asks(p.asks)].filter(Boolean).join(' · '),p.mutual?'You both follow':p.contact&&'In your messages'],shown));
        if(/^(?:nostr:@?|@)?npub1[0-9a-z]+$/i.test(value)||/^[a-f0-9]{64}$/i.test(value)){
          const use=node('button','Use this profile address','esc-secondary');use.type='button';
          use.onclick=()=>run(async()=>{const key=await call('profileKey',{value:value.replace(/^(?:nostr:@?|@)/i,'').toLowerCase()});if(!key||key===context.owner||key===l.author)throw Error('Choose someone other than the buyer or seller.');draft.provider=key;draft.changing=false;});matches.append(use);
        }
        status.textContent=looking?'Looking for people who offer escrow…':matches.childElementCount?'':value?'No provider found. Try another name or paste a profile address.':directoryChecked?'Nobody else offers escrow right now. Paste the profile address of somebody you both trust'+(order&&!order.without?', or go back and choose to pay '+other+' directly.':order?'. Or go back, cancel this order, and order again to pay '+other+' directly.':'.'):'Search by name, or look up people who offer escrow.';
        status.hidden=!status.textContent;
        chooser.append(field('Search',search),status,matches);
        if(!looking)chooser.append(button(directoryChecked?'Look again':'Find people who offer escrow',findProviders,true));
      }
      search.oninput=()=>{draft.query=search.value;const at=search.selectionStart;refresh();search.focus();search.setSelectionRange(at,at);};
      sats.oninput=()=>{draft.amount=sats.value;};mint.onchange=()=>{draft.mint=mint.value;};
      form.append(chooser);
      if(!mints.length)form.append(caption(testMoney?'Your wallet can’t pay in this currency yet.':E.NO_MINT));
      const more=fold('details','Payment details');more.append(field('Where the money is locked (mint)',mint));form.append(more);
      if(changed){const note=node('p',changed,'esc-changed');note.setAttribute('role','status');form.append(note);}
      form.append(submit,caption(bitcoin||wanted?'No money moves until everyone has accepted.':'You pay only after '+other+' accepts.'));
      refresh();
      form.onsubmit=e=>{e.preventDefault();void run(async()=>{
        const third=await call('profileKey',{value:draft.provider});
        const current=await call('listing',{id:listingId});
        // The form is drawn again with what the listing says now, so sending once more accepts that.
        if(costs(current)!==costs(l))return;
        if(current.event_id!==l.event_id)throw Error(other+' just changed this listing. Check it before you send.');
        const sent=await E.propose(call,context.owner,{id:pendingTradeId,listing:current,provider:third,mint:mint.value,sats:Number(sats.value),order,onOrder:saved=>{savedOrderId=saved;}});
        id=sent.id;
        // The order page shows the rest, so an app may close this one.
        if(order)await call('sent',{trade_id:id}).catch(()=>{});
      });};
      return form;
    }
    async function advance(t){
      if(auto.busy||pending||disposed||auto.error&&Date.now()-auto.at<Math.min(LONGEST,RETRY*2**(auto.tries-1)))return;
      auto.busy=true;let moved;const known=seen.token, looked=seen.recovered;
      try{moved=await E.advance(call,context.owner,t,seen);
        // A payment that just passed its check is news, even when nothing had to be sent.
        if(seen.token!==known || t.declined && seen.recovered!==looked)moved||='checked';
        if(!moved && !t.elsewhere && !t.token && !t.declined && t.approved.size===3 && context.owner===t.d.funder && !fee && context.allowFunding!==false){
          fee=await E.wallet(call,t.id,'preview_fund',{terms:t.terms});moved='fee';
        }
        if(auto.error){moved||='recovered';if(unanswered(error))error='';}auto.error='';auto.tries=0;
      }catch(e){moved=auto.error!==e?.message;auto.error=e?.message||'Could not continue. Check your connection.';auto.at=Date.now();auto.tries=(auto.tries||0)+1;}
      finally{auto.busy=false;}
      if(moved&&!disposed&&!pending)await render(true);
    }
    const retry=(label='Try again')=>button(label,async()=>{auto.error='';auto.at=0;auto.tries=0;},true);
    /** A press does nothing more by itself after it failed; the steps in between do. */
    const plain=(text,t,pressed)=>!unanswered(text)?text:pressed?(globalThis.navigator?.onLine===false?'You’re offline. Try again when you’re back.':'The payment service isn’t answering you right now. Try again in a moment.')+(t.token||t.cancelled||t.declined?'':' You only pay once.'):globalThis.navigator?.onLine===false?'You’re offline. '+(t.token?'The money stays locked, and this':'This')+' continues when you’re back.'
      :'The payment service isn’t answering you right now. '+(t.token?'The money stays locked there':context.owner!==t.d.funder?'No money has moved':t.cancelled||t.declined?'Your money isn’t lost':'You only pay once')+', and this tries again by itself.';
    /** Too little money is a step for the buyer, not a fault. */
    const short=text=>/insufficient|not enough/i.test(text||'');
    const missing=text=>Number(/Add (\d+) sats/.exec(text||'')?.[1])||0;
    /** One card that says what happens now, for the person looking at it. */
    function next(t){
      const {d}=t, me=context.owner, order_=!!d.order_id, of=words(t);
      const buyer=person(d.funder), seller=person(d.beneficiary), helper=person(d.provider), total=amount(d.sats,d.mint);
      const say=(action,more)=>E.say(call,me,t,action,more);
      const fresh=async()=>{const s=await state();if(!s||s.id!==t.id||s.dealHash!==t.dealHash||s.termsHash!==t.termsHash||s.declined!==t.declined)throw Error('The trade changed. Check it again.');return s;};
      const decline=async()=>{const s=await fresh();if(s.token)throw Error('The money is already locked.');await say('decline');};
      const others=set=>E.parties(d).filter(p=>!set(p)).map(p=>p===me?'you':person(p)).join(' and ');
      /** Sign a payout someone else prepared. This is what actually moves the money. */
      const sign=direction=>async()=>{
        const s=await fresh(), swap=s.payouts[direction];
        if(!swap)throw Error('Waiting for '+person(E.recipient(d,direction))+' to open Market.');
        await E.sameKey(call,me,s);const token=await E.verify(call,s);
        const out=await E.wallet(call,s.id,'cosign',{terms:s.terms,token,direction,recipient_key:s.joins[E.recipient(d,direction)].key,swap});
        await say('cosign',{direction,swap:out.swap});
        // Releasing the money says the order has arrived.
        if(order_ && direction==='release' && me===d.buyer)await call('received',{id:d.order_id}).catch(()=>{});
      };
      /** The order goes out again with somebody else, and this one is cancelled. */
      const again='Choose someone else, and '+seller+' gets the order again to accept.', another=secondary=>button('Choose another provider',()=>call('chooseProvider',{trade_id:t.id}),secondary);
      const done=t.settled.release?'release':t.settled.refund?'refund':'';
      const quote=(box,msg)=>{const {text,photos}=withPhotos(msg.text);box.append(node('p',person(msg.author)+': '+(text?'“'+text+'”':'')+(photos.length?(text?' · ':'')+(photos.length===1?'1 photo':photos.length+' photos')+' in the shared chat':'')));};
      /** The locked money never includes the provider's own price. */
      const unpaid=box=>{const price=asks(seen.price);if(price!=='Free')box.append(caption((price?'Your price, '+price+', isn’t part of this money.':'This money doesn’t include pay for you.')+' Ask '+buyer+' and '+seller+' for it in the shared chat.'));};
      /** Both sides read who the provider decided for and why, before anything else. */
      const verdict=way=>{const to=E.recipient(d,way);return t.decision?.direction===way && me!==d.provider?helper+' decided for '+(to===me?'you':person(to)):'';};
      const why=(box,way)=>{if(verdict(way) && t.decision.text)box.append(node('p','“'+t.decision.text+'”'));};
      // A payment that was cut off may still have gone through.
      const nothing=me===d.funder && !t.elsewhere && t.approved.size===3 && seen.recovered!=='over'?'Checking whether your payment went through… Your money isn’t lost, and you don’t need to do anything.':
        // Somebody else’s payment may have been cut off, which only their app knows.
        me!==d.funder && t.approved.size===3?'No locked money has arrived.':'No money was locked.';
      if(t.cancelled){
        const by=t.cancelled.by;
        return panel(by?(by===me?'You':person(by))+(t.cancelled.declined?' declined this':' cancelled this'):'Cancelled',t.elsewhere?'The device you used for this order shows whether any money was locked.':nothing);
      }
      // Only the buyer and the seller know who cancelled an order: a trader’s app then declines by itself.
      if(t.declined){const verb=order_ && t.declined!==d.provider?' cancelled this':' declined';const box=panel(order_ && me===d.provider && t.declined!==me?'Cancelled':(t.declined===me?'You':person(t.declined))+verb,nothing+(order_ && t.declined===d.provider?me===d.buyer?' '+again:me===d.seller?' '+buyer+' can choose another provider.':'':''),order_ && me===d.buyer && t.declined===d.provider?'esc-now':'');
        if(order_ && me===d.buyer && t.declined===d.provider)box.append(another());
        return box;}
      if(done){
        // The seller gave it back though nobody had asked them or the provider: the buyer hears why.
        const called=done==='refund' && me===d.funder && !t.disputed && !t.returnAsked && t.cosigners.refund.includes(d.beneficiary);
        const payee=E.recipient(d,done), box=panel(verdict(done)||(done==='release'?'Done':called?person(d.beneficiary)+' cancelled':'Money returned'),payee===me?total+(/^1 /.test(total)?' is ':' are ')+(t.elsewhere?'in the wallet on your other device.':'in your wallet.')+(called&&t.trip?' Nobody is coming, so you can book someone else.':''):person(payee)+' has received '+total+'.','esc-now');
        why(box,done);if(called && t.messages.at(-1)?.author===d.beneficiary)quote(box,t.messages.at(-1));
        if(me===d.provider)unpaid(box);
        if(me!==d.provider && t.disputed && !t.rated){
          const stars=node('select');stars.append(node('option','Choose'));stars.options[0].value='';for(let i=5;i>=1;i--){const o=node('option',i+(i===1?' star':' stars'));o.value=String(i);stars.append(o);}
          const publish=button('Publish rating',async()=>{await call('rate',{profile:d.provider,rating:Number(stars.value),trade_id:t.id});await say('rated');},true);
          publish.disabled=!stars.value;stars.onchange=()=>{publish.disabled=!stars.value;};
          box.append(field('How was '+helper+'?',stars),caption('Your rating is public. The trade and its amount stay private.'),publish);
        }else if(t.rated)box.append(caption('Thanks for rating '+helper+'.'));
        return box;
      }
      // Only the device that joined holds the key. A payer may still release from one that shares its wallet.
      if(t.elsewhere && !(t.token && me===d.funder && seen.sameKey)){
        const at='Open Iris Market on the device you '+(me===d.taker?'ordered':'accepted')+' with ';
        // Two of the three can settle without the key that is gone.
        const lost=box=>{if(me!==d.provider)box.append(caption('Don’t have that device anymore? '+(me===d.funder?seller:buyer)+' and '+helper+' can still settle it together.'),button('Message '+helper,()=>call('contact',{peer:d.provider,trade_id:t.id}),true));return box;};
        if(!t.paid)return lost(panel('You started this on another device',at+(me===d.funder?'to pay, or to see where the money is.':me===d.beneficiary?'to see when the money is locked.'+of(' Don’t hand anything over before that.',' Don’t start before that.'):'to help.'),'esc-now'));
        const out=(t.cosigners.release||[]).length>0, back=(t.cosigners.refund||[]).length>0, mine=confirmed(t), payee=out?E.recipient(d,'release'):back?E.recipient(d,'refund'):undefined;
        const box=me===d.beneficiary && !mine && !out && !back ? panel('Check the payment on your other device',at+'first. '+of('Don’t hand anything over yet.','Don’t start yet.'),'esc-now')
          :panel(out?'Money released':back?'Money on its way back':t.disputed?helping(t):'Paid and locked',
            payee?payee===me?at+'to collect it.':person(payee)+' collects it when they next open Market.'
              :me===d.provider?at+'to decide.':me===d.funder?at+'to release the money.':at+'to collect it when '+buyer+' releases it.','esc-now');
        box.append(row('Locked',total));return lost(box);
      }
      if(!t.joins[me] && me===d.taker){
        const box=panel(order_?of('Sending your order','Sending your booking'):'Sending your request','This finishes by itself. No money has moved.','esc-now');
        if(!inline)ask(box,'decline',{label:'Cancel',question:'Cancel this trade? No money has moved.',confirm:'Cancel trade',action:decline,secondary:true});return box;
      }
      if(!t.joins[me]){
        const provider=me===d.provider, selling=me===d.beneficiary, a=selling?t.asked:null, about=a?.worth?' (about '+money(a.worth,a.currency)+')':'';
        const box=provider?panel('Can you help with this trade?','You step in only if '+buyer+' or '+seller+' asks for help. You never hold the money.','esc-now')
          :selling?panel(order_?buyer+of(' wants to buy this',' wants to book you'):buyer+' wants to trade','They lock '+total+about+of(' before you hand anything over',' before you start')+(d.fiat?', and release it when '+fiatPayment(d.fiat)+' arrives.':'. You get it when they confirm.'),'esc-now')
          :panel(seller+' wants to trade','You lock '+total+(d.fiat?' and release it when '+fiatPayment(d.fiat)+' arrives.':'.'),'esc-now');
        if(!provider)box.append(row('Escrow provider',helper),notice(d.provider)||caption('Accept only if you trust them too. A provider and '+(selling?'buyer':'seller')+' working together could take the money.'));
        else{box.append(row('Amount',total));unpaid(box);}
        const price=a?.price&&(a.inSats?amount(a.price,d.mint):money(a.price,a.currency)), unsure=a&&!a.sats;
        if(a?.unknown)box.append(caption('Your listing doesn’t name a price now. Accept only if '+total+' is what you agreed.'));
        else if(a?.low||unsure){
          const note=node('p',a.low?'That’s less than your price'+(a.changed?' now':'')+': '+(a.worth?money(a.worth,a.currency):total)+' instead of '+price+'.'
            :'Your price is '+price+'. Today’s exchange rate isn’t available, so check what '+total+' is worth before you accept.',a.low?'esc-error':'esc-caption');
          if(a.low)note.setAttribute('role','alert');box.append(note);
        }
        // Whoever asked for something named a budget, and pays what the other person entered.
        const over=!selling&&!provider&&t.asked?.high, unknown=!selling&&!provider&&t.asked?.price>0&&!t.asked.sats, budget=(over||unknown)&&(t.asked.inSats?amount(t.asked.price,d.mint):money(t.asked.price,t.asked.currency));
        const value=over&&t.asked.worth?money(t.asked.worth,t.asked.currency):'';
        if(over){const note=node('p',(value?'That’s about '+value+', more':'That’s more')+' than your budget of '+budget+'.','esc-error');note.setAttribute('role','alert');box.append(note);}
        else if(unknown)box.append(caption('Your budget is '+budget+'. Today’s exchange rate isn’t available, so check what '+total+' is worth before you accept.'));
        const accept=async()=>{const s=await fresh();if(s.declined)throw Error('This trade was declined.');await E.join(call,me,s);};
        if(provider && context.canProvide===false)box.append(caption('Open this on a device that stores your profile key to accept it.'));
        else if(!context.mints.includes(d.mint))box.append(caption('Your wallet can’t use the mint in this trade. Ask for another one.'));
        else if(a?.low||unsure)ask(box,'accept',{label:order_?of('Accept order','Accept job'):'Accept trade',question:a.unknown?'Accept '+total+' for this?':'Accept '+total+(a.worth?', about '+money(a.worth,a.currency)+',':'')+' for something you priced at '+price+'?',confirm:'Accept anyway',secondary:a.low,action:accept});
        else if(over)ask(box,'accept',{label:'Accept trade',question:'Pay '+total+(value?', about '+value+',':'')+' though your budget is '+budget+'?',confirm:'Accept anyway',secondary:true,action:accept});
        else if(unknown)ask(box,'accept',{label:'Accept trade',question:'Pay '+total+' with a budget of '+budget+'?',confirm:'Accept anyway',action:accept});
        else box.append(button(provider?'Accept':order_?of('Accept order','Accept job'):'Accept trade',accept));
        if(!inline || provider)ask(box,'decline',{label:'Decline',question:'Decline this trade?',confirm:'Decline',action:decline,secondary:true});
        return box;
      }
      if(!t.terms){
        const box=panel('Waiting for '+others(p=>t.joins[p])+' to accept','You don’t need to do anything. No money has moved.','esc-now');
        if(order_ && me===d.buyer && !t.joins[d.provider])box.append(caption('If '+helper+' takes too long, you can ask someone else.'),another(true));
        if(!inline)ask(box,'decline',{label:'Cancel',question:'Cancel this trade? No money has moved.',confirm:'Cancel trade',action:decline,secondary:true});return box;
      }
      if(t.approved.size<3)return panel('Getting ready',t.approved.has(me)?'Waiting for '+others(p=>t.approved.has(p))+' to come online.':'Checking the order…','esc-now');
      if(!t.token){
        if(me!==d.funder)return panel('Waiting for '+buyer+' to pay',me===d.beneficiary?of('Don’t hand anything over yet.','Don’t start yet.')+' We’ll tell you when the money is locked.':'You don’t need to do anything.','esc-now');
        const box=panel('Pay '+total,'The money is locked, not sent. '+seller+' gets it when you release it. If you two disagree, '+helper+' decides.','esc-now');
        if(context.allowFunding===false){box.append(caption('Turn on escrow in Settings to pay.'));return box;}
        if(fee){
          // Cut off after Pay was pressed. The same money goes out, however often this is pressed.
          if(fee.started)box.append(caption('Your payment didn’t finish. Finish it here: you only pay once.'));
          if(fee.fee)box.append(row('Payment service fee',amount(fee.fee,d.mint)));
          box.append(caption('You release this money, or get it back, on this device. Keep it until '+of('you have your order.','the job is done.')));
          box.append(button((fee.started?'Finish paying ':'Pay ')+amount(fee.max_total,d.mint),async()=>{
            const s=await fresh();if(s.token)throw Error('This is already paid.');
            await E.sameKey(call,me,s);if(!order_)await E.exactListing(call,d);await E.exactOrder(call,me,t.id,d,true);E.fairDeadline(d);
            const limit=fee.fee;fee=null;
            // If this is cut off, what became of it is looked up without another press.
            seen.recovered='';
            const {token}=await E.wallet(call,s.id,'fund',{terms:s.terms,max_fee:limit});await say('funded',{token});
          }));
        }else if(short(auto.error))box.append(caption(missing(auto.error)?'You need '+amount(missing(auto.error),d.mint)+' more, payment fee included.':'Your wallet doesn’t have enough for this and the fee yet.'),walletButton('Add money',{mint:d.mint,sats:missing(auto.error)||d.sats}),retry('Check again'));
        else if(!auto.error)box.append(caption('Checking your wallet…'));
        if(!inline)ask(box,'decline',{label:'Cancel',question:'Cancel this trade? No money has moved.',confirm:'Cancel trade',action:decline,secondary:true});
        return box;
      }
      const released=(t.cosigners.release||[]).length>0, returning=(t.cosigners.refund||[]).length>0;
      if(released||returning){
        const payee=E.recipient(d,released?'release':'refund');
        const way=released?'release':'refund', box=panel(verdict(way)||(released?'Money released':'Money on its way back'),payee===me?(t.elsewhere?'Open Iris Market on your other device to collect '+total+'.':'Your wallet is collecting '+total+'…'):person(payee)+' collects '+total+' when they next open Market.','esc-now');
        why(box,way);
        if(released && E.refundDue(t,me) && t.payouts.refund)ask(box,'late',{label:'Take the money back',question:seller+' never collected this money. Take it back?',confirm:'Take it back',action:async()=>E.collect(call,me,await fresh(),'refund',seen.token||t.token),secondary:true});
        return box;
      }
      if(me===d.provider)return judge(t,{say,sign,buyer,seller,unpaid});
      let box;
      const told=t.messages.some(m=>m.author===me);
      if(me===d.funder){
        box=t.disputed?panel(helping(t),(told?'The':'Say what happened in the shared chat. The')+' money stays locked until you both agree or '+helper+' decides.','esc-now')
          :t.returnAsked?panel('You asked for your money back','Waiting for '+seller+' to answer. If you can’t agree, ask '+helper+' for help.','esc-now')
          :d.fiat?panel('Locked, waiting for '+fiatPayment(d.fiat),'Release the bitcoin only after the payment has arrived.','esc-now')
          :t.sent==='accepted'?panel('Paid and locked','Now it’s '+seller+'’s turn. '+of('Release the money only when you have your order and it’s right.','Release the money only when the job is done.'),'esc-now')
          :t.sent==='delivered'?panel(of(t.pickup?seller+' says you picked it up':'Your order is marked delivered',seller+' says it’s done'),of('When you have it, check that it’s right, then release the money.','If everything is fine, release the money.'),'esc-now')
          :panel('Paid and locked',(t.sent?of('Your order is on the way. ','The trip has started. '):'')+of('Release the money when you have your order and it’s right.','Release the money when the job is done.'),'esc-now');
        box.append(row('Locked',total));
        if(!t.off)ask(box,'release',{label:d.fiat?'I got paid, release bitcoin':of('I got it, release the money','It’s done, release the money'),question:'Send '+total+' to '+seller+'? You can’t undo this.',confirm:'Release '+total,back:'Not yet',secondary:t.disputed||t.returnAsked||!d.fiat&&t.sent!=='delivered',action:sign('release')});
        if(E.refundDue(t,me))ask(box,'timeout',{label:'Take the money back',question:'The refund date has passed. Only take the money back if you didn’t get what you paid for.',confirm:'Take '+total+' back',action:async()=>{const s=await fresh();if(!s.payouts.refund)await E.claim(call,me,s,'refund',await E.verify(call,s));await E.collect(call,me,await state(),'refund',seen.token||t.token);},secondary:true});
      }else{
        const safe=confirmed(t);
        box=!safe?panel('Checking the payment…',of('Don’t hand anything over yet.','Don’t start yet.'),'esc-now')
          :t.disputed?panel(helping(t),(told?'The':'Say what happened in the shared chat. The')+' money stays locked until you both agree or '+helper+' decides.','esc-now')
          :t.off?panel('This order was cancelled',buyer+'’s payment arrived after that. Don’t '+of('hand anything over','start')+': give the money back.','esc-now')
          :t.returnAsked?panel(buyer+' asks for the money back','Agree, talk it through, or ask '+helper+' to decide.','esc-now')
          :d.fiat?panel('The bitcoin is locked','Send '+fiatPayment(d.fiat)+' now. '+buyer+' releases the bitcoin when it arrives.','esc-now')
          :t.sent && t.sent!=='accepted'?panel('Paid and locked',buyer+of(' releases the money after checking the order.',' releases the money when the job is done.'),'esc-now')
          :panel('Paid and locked, go ahead',of('Hand over the order. '+buyer+' releases the money when they have it.','You can start. '+buyer+' releases the money when the job is done.'),'esc-now');
        if(safe)box.append(row('Locked for you',total+(t.asked?.worth?' (about '+money(t.asked.worth,t.asked.currency)+')':'')));
        // Why they want it back belongs next to the question, not only in the chat.
        const reason=(t.returnAsked||t.disputed) && t.messages.filter(m=>m.author===d.funder).at(-1);
        if(safe && reason)quote(box,reason);
        if(safe && t.returnAsked)ask(box,'giveback',{label:'Give the money back',question:'Send '+total+' back to '+buyer+'? You can’t undo this.',confirm:'Give it back',action:sign('refund')});
      }
      if(me===d.funder && t.returnAsked && t.disputed)box.append(caption('You asked '+seller+' for the money back.'));
      const soon=d.refund_at && !t.disputed && me===d.beneficiary && d.refund_at-Date.now()/1000<7*86400;
      if(me===d.beneficiary && !confirmed(t))return box;
      if(soon)box.append(caption('Still not released. If '+of('you handed the order over','the job is done')+', ask for help before '+day(d.refund_at)+', or '+buyer+' can take the money back.'),button('Ask '+helper+' for help',async()=>{await say('dispute');open.talk=true;}));
      else if(d.refund_at && !(t.off && me===d.beneficiary))box.append(caption(me===d.funder?'If nobody settles this by '+day(d.refund_at)+', you can take the money back.':t.disputed?'If nobody settles this by '+day(d.refund_at)+', '+buyer+' can take the money back.'
        :'If '+buyer+' doesn’t release the money, ask '+helper+' for help before '+day(d.refund_at)+'. After that '+buyer+' can take it back.'));
      else if(!d.refund_at)box.append(caption('This older trade has no refund date. Two of the three people must agree to move the money.'));
      if(cancellable(t)){
        if(me===d.funder)ask(box,'cancel',{label:'Cancel',question:'Ask '+seller+' to cancel? If they agree, you get '+total+' back. If they don’t, '+helper+' can decide.',confirm:'Ask to cancel',back:order_?of('Keep order','Keep booking'):'Go back',secondary:'quiet',action:async()=>{
          const why={message_id:E.uid(),text:'I’d like to cancel this.'};await say('return',why);await say('comment',why);}});
        else if(!t.elsewhere && t.payouts.refund)ask(box,'cancel',{label:'Cancel and return the money',question:'Cancel this and send '+total+' back to '+buyer+'? You can’t undo this.',confirm:'Cancel and return',back:order_?of('Keep order','Keep booking'):'Go back',secondary:'quiet',action:sign('refund')});
        else if(!t.elsewhere)box.append(caption('To cancel and return the money, wait until '+buyer+' opens Market again.'));
      }
      return box;
    }
    function judge(t,{say,sign,buyer,seller,unpaid}){
      const {d}=t;
      if(!t.disputed){const box=panel('Nothing to do right now','The money is locked. If '+buyer+' or '+seller+' asks for help, it shows up here.','esc-now');unpaid(box);return box;}
      const box=panel('Your help is needed','Read the messages, ask questions, then decide who gets '+amount(d.sats,d.mint)+'.','esc-now');
      const silent=[d.buyer,d.seller].filter(p=>!t.messages.some(m=>m.author===p));
      if(silent.length)box.append(caption(silent.map(person).join(' and ')+(silent.length>1?' haven’t':' hasn’t')+' said anything yet. Ask before you decide.'));
      const why=node('textarea');why.rows=2;why.maxLength=1900;why.value=reason;why.placeholder='Write it here first';
      const choices=[], ready=()=>{for(const b of choices)b.disabled=pending||!reason.trim();};why.oninput=()=>{reason=why.value;ready();};
      box.append(field('Your reason, shown to both',why));
      if(!d.fiat)box.append(caption('Ask whether anything was handed over, because you can’t see that here. Then say who keeps it or sends it back.'));
      // Both choices look the same, so the screen does not take a side.
      for(const direction of ['release','refund']){
        const to=person(E.recipient(d,direction));
        if(!t.payouts[direction]){box.append(caption(to+' must open Market once before you can send them the money.'));continue;}
        ask(box,'judge-'+direction,{label:(direction==='release'?'Pay ':'Refund ')+to,question:'Send '+amount(d.sats,d.mint)+' to '+to+'? You can’t undo this.',confirm:'Send it',back:'Not yet',secondary:true,
          action:async()=>{const text=reason.trim();if(!text)throw Error('Write a short reason first.');
            await say('comment',{message_id:await E.hash([t.id,direction,text]),text});await sign(direction)();reason='';}});
        choices.push(...box.lastElementChild.matches('button')?[box.lastElementChild]:box.lastElementChild.querySelectorAll('button'));
      }
      ready();
      return box;
    }
    /** Removes chosen photos once they are sent, or when somebody changes their mind. */
    function forget(gone=[...chosen.talk,...chosen.trouble]){for(const photo of gone)URL.revokeObjectURL(photo.url);for(const place in chosen)chosen[place]=chosen[place].filter(photo=>!gone.includes(photo));}
    /** Adds photos to what somebody is writing. `changed` runs when one comes or goes. */
    function addPhotos(place,changed=()=>{}){
      const box=node('div',null,'esc-photos'), input=node('input');
      input.type='file';input.accept='image/*';input.multiple=true;input.hidden=true;
      const draw=()=>{
        const add=node('button',chosen[place].length?'Add another photo':'Add photos','esc-link');add.type='button';add.disabled=pending||chosen[place].length>=MAX_PHOTOS;add.onclick=()=>input.click();
        box.replaceChildren(...chosen[place].map((photo,i)=>{
          const tile=node('div',null,'esc-photo'), picture=node('img'), remove=node('button','×');
          picture.src=photo.url;picture.alt='Photo '+(i+1);
          remove.type='button';remove.disabled=pending;remove.setAttribute('aria-label','Remove photo '+(i+1));remove.onclick=()=>{forget([photo]);draw();changed();};
          tile.append(picture,remove);return tile;
        }),input,add);
      };
      input.onchange=()=>{
        for(const file of [...input.files].slice(0,MAX_PHOTOS-chosen[place].length))chosen[place].push({file,url:URL.createObjectURL(file)});
        input.value='';
        // News may have redrawn the screen while somebody was choosing.
        if(host.contains(box)){draw();changed();}else void render(true);
      };
      draw();return box;
    }
    /** Sends each chosen photo once and returns the message with their links. */
    async function written(t,place,text){
      readAt=null;const sending=[...chosen[place]];
      for(const [i,photo] of sending.entries())if(!photo.link)try{photo.link=await call('sendPhoto',{trade_id:t.id,file:photo.file,number:i+1});}
        catch{checked();throw Error('Could not send photo '+(i+1)+'. Try again, or remove it.');}
      const whole=[text,...sending.map(photo=>photo.link)].filter(Boolean).join('\n');
      if(!whole || new TextEncoder().encode(whole).length>2000)throw Error('Write a shorter message.');
      return {whole,sent:()=>forget(sending)};
    }
    /** One photo in the shared chat. It opens by itself for somebody who takes part in the chat. */
    function shared(t,photo,open){
      const show=node('button',null,'esc-photo');show.type='button';
      const draw=url=>{const picture=node('img');picture.src=url;picture.alt='';show.classList.toggle('esc-large',large.has(photo));show.setAttribute('aria-label',large.has(photo)?'Make photo smaller':'Make photo larger');
        show.replaceChildren(picture);show.onclick=()=>{large.has(photo)?large.delete(photo):large.add(photo);draw(url);};};
      const load=async()=>{show.disabled=true;show.textContent='Opening…';
        try{const url=await call('openPhoto',{trade_id:t.id,nhash:photo});opened.set(photo,url);draw(url);}catch{show.textContent='Not available. Try again';show.onclick=()=>void load();}finally{show.disabled=false;}};
      if(opened.has(photo))draw(opened.get(photo));else if(open)void load();else{show.textContent='Show photo';show.onclick=()=>void load();}
      return show;
    }
    /** Before anything is on its way, either person can call it off without saying that something is wrong. */
    const cancellable=t=>!t.d.fiat && !t.disputed && !t.returnAsked && (t.sent==='accepted' || !t.d.order_id && !!t.token);
    function trouble(t){
      const {d}=t, me=context.owner;
      // Money that is on its way but can’t be collected still needs somebody who helps.
      const stuck=auto.error && !unanswered(auto.error) && t.cosigners[me===d.funder?'refund':'release']?.length;
      if(me===d.provider || !t.token || t.settled.release || t.settled.refund || !stuck && Object.values(t.cosigners).some(c=>c.length) || t.disputed && (me===d.funder?t.returnAsked:!t.payouts.refund))return null;
      const given=me===d.funder && t.returnAsked ? t.messages.filter(m=>m.author===me).at(-1) : null;
      const box=fold('trouble',me===d.beneficiary && t.sent==='in-transit'?words(t)('Something wrong?','Can’t finish, or something wrong?'):'Something wrong?'), helper=person(d.provider), say=(action,more)=>E.say(call,me,t,action,more);
      // Say what is wrong together with the request, so nobody has to ask first.
      const explain=action=>async()=>{
        const text=wrong.trim();if(!text&&!(given&&action==='dispute'))throw Error('Write what’s wrong first.');
        // What the other person already read goes to the provider as it is.
        if(!text&&!chosen.trouble.length)return say(action,{message_id:given.id,text:given.text});
        // Photos go first, so a request never arrives without them.
        const {whole,sent}=await written(t,'trouble',text);
        if(pendingComment?.text!==whole)pendingComment={message_id:E.uid(),text:whole};
        await say(action,pendingComment);open.talk=true;chosen.talk.push(...chosen.trouble);chosen.trouble=[];comment=text;wrong='';
        // Apps from before the reason travelled with the request read it here.
        await say('comment',pendingComment);comment='';pendingComment=null;sent();
      };
      const soon=d.refund_at && me===d.beneficiary && d.refund_at-Date.now()/1000<7*86400;
      const canReturn=me===d.funder && !t.returnAsked && !stuck, canHelp=!t.disputed && !soon;
      if(canReturn || canHelp){
        const what=node('textarea');what.rows=2;what.maxLength=1900;what.value=wrong;what.placeholder=given?'':'Write it here first';
        what.oninput=()=>{wrong=what.value;keepWords();for(const b of asks)b.disabled=pending||!given&&!wrong.trim();};
        if(given){const {text,photos}=withPhotos(given.text);box.append(caption('You wrote'+(text?': “'+text+'”':' this with photos')+(photos.length&&text?' and added photos':'')+(!photos.length&&/[.!?…]$/.test(text)?' ':'. ')+helper+' gets it too.'));}
        box.append(field(given?'Anything to add?':'What’s wrong?',what),addPhotos('trouble'));
      }
      const asks=[], needsText=b=>{b.disabled=pending||!given&&!wrong.trim();asks.push(b);return b;};
      if(canReturn)box.append(needsText(button('Ask '+person(d.beneficiary)+' for my money back',explain('return'),true)));
      if(me===d.beneficiary && !stuck && !t.elsewhere && !t.returnAsked && !cancellable(t) && t.payouts.refund)ask(box,'giveback',{label:'Give the money back',question:'Send '+amount(d.sats,d.mint)+' back to '+person(d.funder)+'? You can’t undo this.',confirm:'Give it back',secondary:true,action:async()=>{
        // What they wrote is the reason, and it reads best before the money moves.
        const text=wrong.trim();
        if(text || chosen.trouble.length){
          const {whole,sent}=await written(t,'trouble',text);
          if(pendingComment?.text!==whole)pendingComment={message_id:E.uid(),text:whole};
          await say('comment',pendingComment);wrong='';chosen.trouble=[];pendingComment=null;sent();
        }
        const swap=t.payouts.refund;await E.sameKey(call,me,t);const token=await E.verify(call,t);
        const out=await E.wallet(call,t.id,'cosign',{terms:t.terms,token,direction:'refund',recipient_key:t.joins[d.funder].key,swap});await say('cosign',{direction:'refund',swap:out.swap});}});
      if(canHelp)box.append(needsText(button('Ask '+helper+' for help',explain('dispute'),true)),caption(helper+' reads what you both write, then decides who gets the money.'));
      return box;
    }
    function talk(t){
      const {d}=t, me=context.owner;
      const room=fold('talk','Shared chat'+(t.messages.length?' ('+t.messages.length+')':''));
      if(t.terms && !t.declined && !t.cancelled){
        room.append(caption(E.parties(d).filter(p=>p!==me).map(person).join(' and ')+' can read these.'));
        const log=node('div',null,'esc-log');log.setAttribute('aria-label','Trade messages');
        const told=t.messages.some(m=>m.author===me);
        for(const msg of t.messages){const line=node('div');const {text,photos}=withPhotos(msg.text);line.append(node('strong',msg.author===me?'You':person(msg.author)));if(text)line.append(node('p',text));if(photos.length){const set=node('div',null,'esc-photos');set.append(...photos.map(photo=>shared(t,photo,msg.author===me||told)));line.append(set);}log.append(line);}
        const input=node('textarea');input.rows=2;input.maxLength=2000;input.value=comment;
        const send=button('Send',async()=>{
          const {whole,sent}=await written(t,'talk',input.value.trim());
          if(pendingComment?.text!==whole)pendingComment={message_id:E.uid(),text:whole};
          await E.say(call,me,t,'comment',pendingComment);comment='';pendingComment=null;sent();
        });
        const ready=()=>{send.disabled=pending||!input.value.trim()&&!chosen.talk.length;};
        ready();input.oninput=()=>{comment=input.value;keepWords();ready();};
        room.append(log,field('Message',input),addPhotos('talk',ready),send);
      }
      for(const peer of E.parties(d).filter(p=>p!==me && (!inline || p===d.provider)))room.append(button('Message only '+person(peer),async()=>{
        // What was written here goes along, so nobody sends it to everyone by mistake.
        const text=comment.trim();await call('contact',{peer,trade_id:t.id,...(text?{text}:{})});comment='';
      },true));
      return room;
    }
    function details(t){
      const {d}=t, me=context.owner, box=fold('details','Details'), who=p=>p===me?'You':person(p);
      if(d.quantity>1)box.append(row('Quantity',String(d.quantity)));
      box.append(row('Amount',amount(d.sats,d.mint)));
      if(d.fiat)box.append(row('Paid with',fiatPayment(d.fiat)));
      box.append(row(t.trip?'Customer':'Buyer',who(d.buyer)),row(t.trip?'Driver or courier':'Seller',who(d.seller)),row('Escrow provider',who(d.provider)));
      const price=asks(seen.price);if(price)box.append(row('Provider’s price',price));
      const about=notice(d.provider);if(about)box.append(about);
      if(d.refund_at)box.append(row('Refund date',day(d.refund_at)));
      box.append(row('Payment service',new URL(d.mint).host),caption('Two of these three people must sign to move the money.'));
      const identities=fold('ids','Profile IDs');identities.classList.add('esc-identities');for(const [role,key] of [['Buyer',d.buyer],['Seller',d.seller],['Provider',d.provider]])identities.append(row(role,key));box.append(identities);
      return box;
    }
    async function render(force=false){
      const revision=++epoch, stale=()=>disposed||revision!==epoch;
      try{
        const t=await state();if(stale())return;
        if(!t){if(!force&&host.childElementCount)return;const form=await start();if(stale())return;problem(form,error);
          const searching=host.contains(document.activeElement)&&document.activeElement.type==='search';
          host.replaceChildren(form);if(searching)form.querySelector('input[type=search]')?.focus();
          const note=form.querySelector('.esc-error')||form.querySelector('.esc-changed'), news=note?.textContent||'';if(news&&news!==shown)reveal(note);shown=news;return;}
        // How far the goods are decides whose turn it is.
        const linked=t.d.order_id && context.owner!==t.d.provider?await call('order',{id:t.d.order_id}).catch(()=>null):null;
        t.sent=t.token&&['accepted','in-transit','delivered'].includes(linked?.status)?linked.status:'';t.trip=!!linked?.trip;t.pickup=linked?.fulfillment==='pickup';
        t.off=!!t.token && linked?.status==='cancelled';
        t.cancelled=!t.token && linked?.status==='cancelled'?{by:linked.cancelled_by,declined:linked.declined===true}:null;
        if(linked?.elsewhere && linked.status!=='requested' && !t.joins[context.owner])t.elsewhere=true;
        // Whoever posted the listing must see how the money compares with what it says, before and after it is locked.
        if((context.owner===t.d.beneficiary || context.owner===t.d.funder && t.d.maker===t.d.funder) && !t.d.fiat && (seen.asked===undefined || seen.asked?.price && !seen.asked.sats))seen.asked=await E.asked(call,t.d).catch(()=>undefined);
        t.asked=seen.asked;
        if(seen.price===undefined)seen.price=await call('price',{key:t.d.provider}).catch(()=>null);
        if(t.elsewhere && t.token && context.owner===t.d.funder && !seen.sameKey)seen.sameKey=await E.sameKey(call,context.owner,t).then(()=>true,()=>false);
        await recallWords(t);
        if(stale())return;
        const fingerprint=await E.hash([t.sent,t.trip,t.cancelled,t.elsewhere,t.paid,seen.sameKey||false,t.asked||null,t.id,t.dealHash,t.termsHash,t.tokens.map(x=>x.length),t.disputed,t.returnAsked,Object.keys(t.joins),[...t.approved].sort(),Object.keys(t.payouts),Object.keys(t.payoutConflicts),Object.values(t.cosigns).map(x=>x.length),t.settled,t.rated,t.declined||null,t.messages.map(m=>m.id)]);
        if(stale())return;
        if(force||fingerprint!==lastState){
          lastState=fingerprint;
          if(t.disputed && !t.settled.release && !t.settled.refund)open.talk=true;
          const view=node('div',null,'esc-trade');if(!inline)view.append(heading(t.d.title));
          const now=t.settled.release||t.settled.refund?3:t.token&&(context.owner!==t.d.beneficiary||confirmed(t))?2:t.approved.size===3?1:0;
          const rail=node('ol',null,'esc-progress');rail.setAttribute('aria-label','Progress');
          [now?'Accepted':'Accepting','Money locked',t.settled.refund||t.cosigners.refund?.length&&!t.cosigners.release?.length?'Returned':'Released'].forEach((label,i)=>{const li=node('li',label);if(i<now)li.className='done';if(i===Math.max(0,now-1))li.setAttribute('aria-current','step');rail.append(li);});
          const card=next(t);
          const stuck=auto.error&&!t.settled.release&&!t.settled.refund&&!(!t.token&&short(auto.error));
          problem(card,plain(error,t,true)||(stuck?plain(auto.error,t):''));if(stuck)card.append(retry());
          view.append(card,rail);
          const folds=node('div',null,'esc-folds');for(const part of [trouble(t),talk(t),details(t)])if(part)folds.append(part);
          view.append(folds);
          const typing=host.contains(document.activeElement)&&document.activeElement.tagName==='TEXTAREA'?[...host.querySelectorAll('textarea')].indexOf(document.activeElement):-1;
          host.replaceChildren(view);newest(view);
          if(typing>=0){const input=view.querySelectorAll('textarea')[typing];input?.focus();input?.setSelectionRange(input.value.length,input.value.length);}
          // The question someone just opened, or what went wrong, must not stay below the edge of the screen.
          const news=error||prompt, spot=news&&news!==shown&&view.querySelector(error?'.esc-error':'.esc-confirm');shown=news;if(spot)reveal(spot);
        }
        void advance(t);
      }catch(e){if(stale())return;const box=panel('Can’t open this trade',e?.message||'Try reopening it.');box.append(button('Try again',async()=>{}));host.replaceChildren(box);}
    }
    void render(true);
    // Dates pass and connections return without any new message arriving.
    const timer=setInterval(()=>{if(!pending&&!disposed&&id&&!document.hidden)void render();},RETRY);
    const back=()=>{auto.at=0;auto.tries=0;if(unanswered(error))error='';if(!pending&&!disposed&&id)void render(true);};
    globalThis.window?.addEventListener('online',back);
    // reload also redraws checkout, while the reader is not typing in it, so names that arrive later replace placeholders.
    return {refresh:()=>{if(short(auto.error))auto.at=0;if(!pending&&id)void render();},reload:()=>{if(!pending&&!disposed&&(id||!host.contains(document.activeElement)))void render(true);},close:()=>{disposed=true;epoch++;forget();clearInterval(timer);globalThis.window?.removeEventListener('online',back);host.replaceChildren();}};
  }
  globalThis.IrisEscrow.mount=mount;
})();
