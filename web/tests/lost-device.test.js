import test from 'node:test';
import assert from 'node:assert/strict';
import {generateSecretKey,getPublicKey} from 'nostr-tools';
import {createCashuWallet} from '../src/wallet/client.ts';
import {escrowRoot} from '../src/wallet/escrow.ts';
import {findMoney} from '../src/wallet/found.ts';
import {deviceWalletSeed,firstWalletSeed,newWords} from '../src/recovery-words.ts';
import {createVault} from '../src/messaging/vault.ts';
import {startLocalTestMint} from '../scripts/demo/local-mint.ts';

const configured=!!process.env.MARKET_DEMO_MINT_BINARY;
const store=()=>{let row;return {read:async()=>structuredClone(row),write:async value=>{row=structuredClone(value);}};};

test('the words alone bring the money of every lost device into a new browser',{skip:!configured&&'requires the pinned local test mint',timeout:90_000},async t=>{
  const mint=await startLocalTestMint(),url=mint.url;t.after(()=>mint.close());
  const words=newWords(),[tablet,phone]=[0,0].map(()=>getPublicKey(generateSecretKey()));
  const open=async seed=>{
    const wallet=createCashuWallet({vault:createVault({backend:store()}),developerMint:url,allowedMints:[url],newKey:async()=>({seed,escrowRoot:escrowRoot(firstWalletSeed(words))})});
    await wallet.enable({mintUrl:url});assert(wallet.isFrom(seed));return wallet;
  };
  const add=async(wallet,sats)=>{
    const {id}=await wallet.createInvoice(sats),before=Number(wallet.state().balance);
    for(let tries=0;Number(wallet.state().balance)<before+sats;tries++){assert(tries<60,'the test money never came');await new Promise(resolve=>setTimeout(resolve,250));await wallet.checkInvoice(id).catch(()=>{});}
  };
  const first=await open(firstWalletSeed(words)),second=await open(deviceWalletSeed(words,tablet));
  await add(first,60);await add(second,21);
  const {maxTotal,fee}=await first.previewSend(10),paid=await first.send({amount:10,maxFee:fee});assert(maxTotal);
  const shop=await open(firstWalletSeed(newWords()));await shop.receive(paid.token);
  const expected=Number(first.state().balance)+Number(second.state().balance);

  const own=deviceWalletSeed(words,phone),fresh=await open(own),search={words,devices:[tablet,phone],mints:[url],own};
  const {money,unreached}=await findMoney(search);
  assert.deepEqual(unreached,[]);assert.equal(money.reduce((sum,{sats})=>sum+sats,0),expected);
  for(const {token} of money)await fresh.receive(token);
  const here=Number(fresh.state().balance);assert(here>0&&here<=expected);
  assert.deepEqual(await findMoney(search),{money:[],unreached:[]},'nothing is left behind, and what is here is not found again');
  const quote=await fresh.previewSend(5);await shop.receive((await fresh.send({amount:5,maxFee:quote.fee})).token);
  assert.deepEqual((await findMoney({...search,mints:['http://127.0.0.1:9']})).unreached,['http://127.0.0.1:9']);
});
