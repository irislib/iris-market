import test from 'node:test';
import assert from 'node:assert/strict';
import {createChatDrafts} from '../src/chat-drafts.ts';

test('purchase enquiry remains a draft through sign-in and does not overwrite typing',()=>{
  const drafts=createChatDrafts();
  assert.equal(drafts.select('seller','','I would like this bicycle.'),'I would like this bicycle.');
  assert.equal(drafts.select('seller','Can I collect tomorrow?','Another listing'),'Can I collect tomorrow?');
  assert.equal(drafts.select('friend','Can I collect tomorrow?'),'');
  assert.equal(drafts.select('seller','Hello friend'),'Can I collect tomorrow?');
  assert.equal(drafts.select('friend','Can I collect tomorrow?'),'Hello friend');
  drafts.clear('seller');assert.equal(drafts.select('seller','Hello friend'),'');
});

test('a payment code as long as a message may be is not cut off on the way into the draft',()=>{
  const code='cashuB'+'a'.repeat(15_000);
  assert.equal(createChatDrafts().select('seller','',code),code);
});
