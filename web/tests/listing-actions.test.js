import test from 'node:test';
import assert from 'node:assert/strict';
import {listingEnquiry} from '../src/listing-actions.ts';
const author='12'.repeat(32);
test('selling action prepares a purchase enquiry in plain words and does not perform checkout',()=>{
 const result=listingEnquiry({id:author+':desk + 1',title:'Oak desk',side:'offer'});
 assert.equal(result.label,'Buy');assert.equal(result.draft,'I’d like to buy “Oak desk”.','the conversation itself carries the listing');
});
test('buying listings prepare a response rather than a purchase of the request',()=>{
 const result=listingEnquiry({id:author+':help',title:'Moving help',side:'request'});assert.equal(result.label,'Respond');assert.equal(result.draft,'I can help with “Moving help”.');
});
