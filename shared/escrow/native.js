(() => {
  const pending=new Map();
  let serial=0, screen;
  /** Files travel to the app as text. */
  const packed=file=>new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(Error('Could not read this photo.'));reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');reader.readAsDataURL(file);});
  async function call(method,args={}){
    if(args.file instanceof Blob){
      if(args.file.size>32*1024*1024)throw Error('Choose a smaller photo.');
      args={...args,file:undefined,data:await packed(args.file)};
    }
    const request=JSON.stringify({method,args});
    if(window.webkit?.messageHandlers?.escrow){
      const response=JSON.parse(await window.webkit.messageHandlers.escrow.postMessage(request));
      if(response.error)throw Error(response.error);
      return response.result;
    }
    const id=++serial;
    return new Promise((resolve,reject)=>{
      pending.set(id,{resolve,reject});
      window.IrisNativeEscrow.request(id,request);
    });
  }
  window.escrowAnswer=(id,response)=>{
    const entry=pending.get(id);if(!entry)return;pending.delete(id);
    response.error?entry.reject(Error(response.error)):entry.resolve(response.result);
  };
  const host=document.querySelector('#trade');
  /** On an iPhone the page follows the person's text size, as far as the app around it does. Android does this by itself. */
  function textSize(){
    if(!CSS.supports('-webkit-touch-callout','none'))return;
    const probe=document.createElement('p');probe.style.font='-apple-system-body';document.body.append(probe);
    const body=parseFloat(getComputedStyle(probe).fontSize);probe.remove();
    if(body)document.documentElement.style.fontSize=Math.min(33,Math.max(14,body))*16/17+'px';
  }
  textSize();document.addEventListener('visibilitychange',textSize);
  /** Carries trades along while no page shows them. The app says which ones need it. */
  function tend(){
    const E=window.IrisEscrow, run=E.tender(call);let again=false, busy=false;
    const go=async()=>{
      if(busy){again=true;return;}
      busy=true;
      try{do{again=false;const {owner,ids}=await call('trades');await run(owner,ids);}while(again);}catch{}
      finally{busy=false;}
    };
    const timer=setInterval(go,60000);void go();
    return {refresh:()=>void go(),close(){clearInterval(timer);}};
  }
  void call('selection').then(selection=>{
    if(selection.background){screen=tend();return;}
    if(selection.request){
      const {id,provider}=selection.request;
      void call('context').then(context=>window.IrisEscrow.request(call,context,{id,provider,listing_id:selection.listing_id,order:selection.order}))
        .then(()=>call('requested'),error=>call('requested',{error:error?.message||'Could not send this order.'}));
      return;
    }
    if(selection.inline){document.documentElement.classList.add('esc-embedded');host.classList.add('esc-inline');}
    // The order page around an embedded one gives it exactly the room it needs. A page of its own says once that it is there.
    let last=0;
    const sized=new ResizeObserver(()=>{
      const height=Math.ceil(host.getBoundingClientRect().height);
      if(height===last || !selection.inline && !host.hasChildNodes())return;
      last=height;void call('size',{height}).catch(()=>{});
      if(!selection.inline)sized.disconnect();
    });
    sized.observe(host);
    // The page around an embedded one scrolls, so the app is told what to bring into view.
    const reveal=el=>requestAnimationFrame(()=>{const {top,bottom}=el.getBoundingClientRect();void call('show',{top,bottom}).catch(()=>{});});
    if(selection.inline){
      // The keyboard covers the lower half of the page while it opens, and text grows its field.
      const writing=()=>{const field=document.activeElement;if(field?.matches?.('textarea,input'))reveal(field);};
      host.addEventListener('focusin',()=>setTimeout(writing,400));host.addEventListener('input',writing);
    }
    screen=window.IrisEscrow.mount(host,call,selection,selection.inline?{inline:true,reveal}:{});
  }).catch(()=>{host.textContent='Reopen this trade to continue.';});
  window.escrowRefresh=()=>{textSize();screen?.refresh();};
  window.escrowClose=()=>{screen?.close();pending.clear();};
  window.addEventListener('pagehide',()=>{screen?.close();pending.clear();});
})();
