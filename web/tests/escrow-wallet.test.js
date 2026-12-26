import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { getPubKeyFromPrivKey, schnorrSignDigest } from '@cashu/cashu-ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { createVault } from '../src/messaging/vault.ts';
import { createCashuWallet } from '../src/wallet/client.ts';
import { policy } from '../src/wallet/escrow.ts';
import { startLocalTestMint } from '../scripts/demo/local-mint.ts';

const context='iris-market/escrow-provider/cashu-2of3-v2\0';
const legacyContext='iris-market/escrow-provider/cashu-2of3-v1\0';

test('escrow provider certificates bind trade_id and reject v1 or cross-trade replays', () => {
  const mkKey = () => Buffer.from(getPubKeyFromPrivKey(randomBytes(32))).toString('hex');
  const buyer_key = mkKey(), seller_key = mkKey(), providerKey = mkKey();
  const identity = randomBytes(32);
  const profile = Buffer.from(getPubKeyFromPrivKey(identity)).toString('hex').slice(2);
  const tradeA = '1'.repeat(64), tradeB = '2'.repeat(64);
  const v2Sig = schnorrSignDigest(sha256(Buffer.concat([Buffer.from(context), Buffer.from(tradeA, 'hex'), Buffer.from(providerKey, 'hex')])), identity);
  const v1Sig = schnorrSignDigest(sha256(Buffer.concat([Buffer.from(legacyContext), Buffer.from(providerKey, 'hex')])), identity);
  const terms = { mint: 'https://mint.example', sats: 31, buyer_key, seller_key, provider: { key: providerKey, profile, signature: v2Sig } };
  assert.deepEqual(policy(terms, tradeA), [buyer_key, seller_key, providerKey]);
  assert.throws(() => policy(terms, tradeB), /did not authorize/);
  assert.throws(() => policy({ ...terms, provider: { ...terms.provider, signature: v1Sig } }, tradeA), /did not authorize/);
  assert.throws(() => policy(terms, 'not-a-trade-id'), /Invalid escrow trade/);
});
function backend(){
  let row;
  return {read:async()=>structuredClone(row),write:async(next,expected)=>{
    assert.equal(row?.version||0,expected);
    row=structuredClone(next);
  }};
}
function openWallet(mint,db=backend()){
  return createCashuWallet({developerMint:mint,allowedMints:[mint],vault:createVault({backend:db})});
}
test('Iris wallets fund, co-sign, recover and spend a Cashu escrow payout or refund', {
  skip: !process.env.MARKET_DEMO_MINT_BINARY && 'requires the pinned local test mint',
},async()=>{
  const mint=await startLocalTestMint();
  const fetchLocal=globalThis.fetch;
  let loseResponse=false, disconnectBeforeSwap=false, lateCheck=false, swaps=0;
  globalThis.fetch=async(url,options)=>{
    assert.equal(new URL(url).origin,mint.url);
    if(String(url).endsWith('/v1/swap')){
      if(disconnectBeforeSwap){disconnectBeforeSwap=false;throw Error('Test offline before submitting escrow payment');}
      swaps++;lateCheck=false;
    }
    const response=await fetchLocal(url,options);
    if(lateCheck && String(url).endsWith('/v1/checkstate'))return new Response((await response.text()).replaceAll('"SPENT"','"UNSPENT"'),response);
    if(loseResponse && String(url).endsWith('/v1/swap') && response.ok){
      loseResponse=false; await response.body?.cancel(); throw Error('Test lost the successful mint response');
    }
    return response;
  };
  try{
    const buyerStore=backend(), sellerStore=backend();
    let buyer=openWallet(mint.url,buyerStore), seller=openWallet(mint.url,sellerStore);
    const provider=openWallet(mint.url);
    for(const wallet of [buyer,seller,provider])await wallet.enable({mintUrl:mint.url});
    const invoice=await buyer.createInvoice(256);
    const until=Date.now()+10000;
    while(buyer.state().balance==='0'){
      assert.ok(Date.now()<until,'Local test top-up timed out');
      await new Promise(r=>setTimeout(r,100));
      await buyer.checkInvoice(invoice.id);
    }
    for(const [direction,path] of [['release','agreed'],['refund','agreed'],['refund','returned'],['refund','raced'],['refund','raced at once'],['refund','timeout']]){
      const trade_id=randomBytes(32).toString('hex'), key=w=>w.escrow({op:'key',trade_id}).then(r=>r.key);
      const buyer_key=await key(buyer), seller_key=await key(seller), providerKey=await key(provider);
      const identity=randomBytes(32);
      const profile=Buffer.from(getPubKeyFromPrivKey(identity)).toString('hex').slice(2);
      const signature=schnorrSignDigest(sha256(Buffer.concat([Buffer.from(context),Buffer.from(trade_id,'hex'),Buffer.from(providerKey,'hex')])),identity);
      const refund_at=Math.floor(Date.now()/1000)+(path==='timeout'?20:3600);
      const terms={mint:mint.url,sats:31,buyer_key,seller_key,provider:{key:providerKey,profile,signature},...(path==='agreed'?{}:{refund_at,refund_key:buyer_key})};
      const act=async(wallet,op,more={})=>{try{return await wallet.escrow({op,trade_id,terms,direction,...more});}catch(error){error.message=op+' '+error.message;throw error;}};
      assert.deepEqual(await act(buyer,'recover_funding'),{token:null});
      const quote=await act(buyer,'preview_fund');
      const before=Number(buyer.state().balance);
      disconnectBeforeSwap=true;
      await assert.rejects(act(buyer,'fund',{max_fee:quote.fee}));
      const priorSwaps=swaps;
      assert.equal((await buyer.recover('escrow-fund-'+trade_id)).state,'pending');
      assert.deepEqual(await act(buyer,'recover_funding'),{token:null});
      assert.equal(swaps,priorSwaps);
      if(path==='agreed'){
        // Called off before the money ever left: it can be used again, but not while it may still be on its way.
        assert.ok(Number(buyer.state().balance)<before,'set aside');
        assert.deepEqual(await act(buyer,'recover_funding',{over:true}),{token:null,waiting:true});
        const clock=Date.now;Date.now=()=>clock()+61_000;
        try{assert.deepEqual(await act(buyer,'recover_funding',{over:true}),{token:null});}finally{Date.now=clock;}
        assert.equal(Number(buyer.state().balance),before);assert.equal(swaps,priorSwaps);
        assert.ok(!buyer.state().history.some(row=>row.id==='escrow-fund-'+trade_id));
        assert.equal((await act(buyer,'preview_fund')).max_total,quote.max_total);
      }
      loseResponse=true;
      await assert.rejects(act(buyer,'fund',{max_fee:quote.fee}));
      await buyer.destroy(); buyer=openWallet(mint.url,buyerStore);await buyer.restore();
      const {token}=await act(buyer,'recover_funding');
      assert.equal(before-Number(buyer.state().balance),quote.max_total);
      assert.equal((await act(buyer,'fund',{max_fee:quote.fee})).token,token);
      const fundingId='escrow-fund-'+trade_id;
      assert.equal(buyer.state().history.find(row=>row.id===fundingId).escrow,'funding');
      assert.equal(buyer.state().history.find(row=>row.id===fundingId).canReclaim,false);
      assert.ok(!('token' in await buyer.recover(fundingId)));
      await assert.rejects(buyer.getToken(fundingId),/Open the trade/);
      await assert.rejects(buyer.previewReclaimToken(fundingId),/ordinary/);
      const {amount}=await act(seller,'check',{token});
      assert.ok(amount>=31);
      const recipient=direction==='release'?seller:buyer, signer=direction==='release'?buyer:path==='returned'?seller:provider;
      // The seller already asked for the payout, then agrees to a return.
      if(path==='returned'){await seller.escrow({op:'prepare',trade_id,terms,direction:'release',token});assert.equal(seller.state().pending.length,0);}
      const recipient_key=await key(recipient);
      const prior=Number(recipient.state().balance);
      const {swap}=await act(recipient,'prepare',{token});
      assert.ok(!JSON.stringify(swap).includes('blinding'));
      assert.deepEqual((await act(recipient,'prepare',{token})).swap,swap);
      await assert.rejects(act(recipient,'complete',{token,swap}),/Two signatures/);
      if(path==='timeout'){
        await assert.rejects(seller.escrow({op:'check',trade_id,terms:{...terms,refund_at:refund_at+1},token}),/different/);
        while(Date.now()/1000<=refund_at+1)await new Promise(r=>setTimeout(r,200));
        await assert.rejects(seller.escrow({op:'complete',trade_id,terms,direction:'release',token,swap}));
        assert.equal((await act(buyer,'complete',{token,swap})).received,amount);
        assert.equal(Number(buyer.state().balance),prior+amount);
        await assert.rejects(act(seller,'check',{token}),/already spent/);
        continue;
      }
      if(path.startsWith('raced')){
        // The buyer lets the money go in the moment the provider gives it back.
        const wanted=await seller.escrow({op:'prepare',trade_id,terms,direction:'release',token});
        const released=await buyer.escrow({op:'cosign',trade_id,terms,direction:'release',token,swap:wanted.swap,recipient_key:seller_key});
        const returned=await provider.escrow({op:'cosign',trade_id,terms,direction:'refund',token,swap,recipient_key:buyer_key});
        assert.equal((await act(buyer,'complete',{token,swap:returned.swap})).received,amount);
        const late=()=>seller.escrow({op:'complete',trade_id,terms,direction:'release',token,swap:released.swap});
        if(path==='raced at once'){
          // The mint says the money is still there, and gives it away before this wallet asks for it.
          lateCheck=true;await assert.rejects(late(),/went the other way/);assert.equal(lateCheck,false,'it did ask for the money');
          assert.equal(seller.state().pending.length,0,'nothing is left to check by hand');
          continue;
        }
        await assert.rejects(late(),/went the other way/);
        assert.equal(seller.state().pending.length,0,'nothing is still on its way');
        await assert.rejects(late(),/went the other way/);
        continue;
      }
      const mutated=structuredClone(swap);mutated.outputs[0].B_=providerKey;
      await assert.rejects(act(signer,'cosign',{token,swap:mutated,recipient_key}));
      await assert.rejects(act(signer,'cosign',{token,swap,recipient_key:await key(signer)}));
      const signed=(await act(signer,'cosign',{token,swap,recipient_key})).swap;
      assert.deepEqual((await act(signer,'cosign',{token,swap,recipient_key})).swap,signed);
      if(path==='returned')await assert.rejects(seller.escrow({op:'prepare',trade_id,terms,direction:'release',token}),/already signed/);
      loseResponse=true;
      await assert.rejects(act(recipient,'complete',{token,swap:signed}));
      await recipient.destroy();
      const reopened=openWallet(mint.url,direction==='release'?sellerStore:buyerStore);await reopened.restore();
      if(direction==='release')seller=reopened;else buyer=reopened;
      assert.equal((await act(reopened,'complete',{token,swap:signed})).received,amount);
      assert.equal((await act(reopened,'complete',{token,swap:signed})).received,amount);
      assert.equal(Number(reopened.state().balance),prior+amount);
      const payout=reopened.state().history.find(row=>row.id==='escrow-claim-'+trade_id);
      assert.equal(payout.escrow,direction==='refund'?'refund':'payout');
      await assert.rejects(act(reopened,'check',{token}),/already spent/);
      const payment=await reopened.previewSend(4), sent=await reopened.send({amount:4,maxFee:payment.fee});
      await provider.receive(sent.token);
    }
  } finally {globalThis.fetch=fetchLocal;await mint.close();}
});

test('paying costs exactly what the person was quoted, whichever coins the wallet holds', {
  skip: !process.env.MARKET_DEMO_MINT_BINARY && 'requires the pinned local test mint',
},async()=>{
  const mint=await startLocalTestMint(), wallets=[0,1,2].map(()=>openWallet(mint.url)), [buyer]=wallets;
  try{
    for(const wallet of wallets)await wallet.enable({mintUrl:mint.url});
    // Several small top-ups leave a wallet with many small coins, where picks differ in cost.
    for(const amount of [21,37,64,13,55,90]){
      const before=buyer.state().balance, invoice=await buyer.createInvoice(amount), until=Date.now()+10000;
      while(buyer.state().balance===before){assert.ok(Date.now()<until,'Local test top-up timed out');await new Promise(r=>setTimeout(r,50));await buyer.checkInvoice(invoice.id);}
    }
    for(let round=0;round<8;round++){
      const trade_id=randomBytes(32).toString('hex'),[buyer_key,seller_key,providerKey]=await Promise.all(wallets.map(w=>w.escrow({op:'key',trade_id}).then(r=>r.key)));
      const identity=randomBytes(32),profile=Buffer.from(getPubKeyFromPrivKey(identity)).toString('hex').slice(2);
      const signature=schnorrSignDigest(sha256(Buffer.concat([Buffer.from(context),Buffer.from(trade_id,'hex'),Buffer.from(providerKey,'hex')])),identity);
      const terms={mint:mint.url,sats:24,buyer_key,seller_key,provider:{key:providerKey,profile,signature}};
      const before=Number(buyer.state().balance),quote=await buyer.escrow({op:'preview_fund',trade_id,terms});
      await buyer.escrow({op:'fund',trade_id,terms,max_fee:quote.fee});
      const left=Number(buyer.state().balance);assert.ok(before-left<=quote.max_total,'never more than quoted');
      const sent=await buyer.previewSend(3);await buyer.send({amount:3,maxFee:sent.fee});
      assert.ok(left-Number(buyer.state().balance)<=Number(sent.maxTotal),'nor for a plain transfer');
    }
  } finally {for(const wallet of wallets)await wallet.destroy();await mint.close();}
});
