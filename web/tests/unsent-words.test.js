import test from 'node:test';
import assert from 'node:assert/strict';
import {createVault} from '../src/messaging/vault.ts';
import {unsentWords} from '../src/unsent-words.ts';

function backend(){
  let row;
  return {row:()=>row,read:async()=>row,write:async(value,version)=>{assert.equal(row?.version??0,version);row=value;}};
}
const words=(own,account=backend())=>unsentWords({vault:()=>createVault({backend:own}),account:()=>createVault({backend:account,iterations:1000})});

test('unsent words come back after a reload, locked at rest, and are gone once sent',async()=>{
  const own=backend(),page=words(own);
  assert.equal(await page.read('me/chat/sam'),'');assert.equal(own.row(),undefined,'looking stores nothing');
  page.write('me/chat/sam','Is the lam');page.write('me/chat/sam','Is the lamp');assert.equal(await page.read('me/chat/sam'),'Is the lamp','before it is saved too');
  await page.flush();assert.doesNotMatch(Buffer.from(own.row().ciphertext).toString('latin1'),/lamp/);
  const later=words(own);assert.equal(await later.read('me/chat/sam'),'Is the lamp');assert.equal(await later.read('other/chat/sam'),'');
  page.write('me/chat/bea','Hello');await page.flush();later.write('me/chat/sam','');await later.flush();
  assert.equal(await words(own).read('me/chat/sam'),'');assert.equal(await words(own).read('me/chat/bea'),'Hello','another tab’s words stay');
});
test('beside messages that need a password nothing is kept',async()=>{
  const own=backend(),account=backend();await createVault({backend:account,iterations:1000}).create({}, {password:'a long password'});
  const page=words(own,account);page.write('me/chat/sam','Hello');await page.flush();
  assert.equal(own.row(),undefined);
});
