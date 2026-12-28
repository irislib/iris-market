import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {eventually, lookupGitHubRelease, previousRelease, publicationRecord, recordFrom, requireListed, validateGitHubRelease, validateOptionalGitHubProof, validatePublicProof} from './publish-alpha.mjs';

const expected={tag:'v0.1.3-alpha.1',sourceCommit:'a'.repeat(40),files:Array.from({length:11},(_,index)=>({name:`asset-${index}`,bytes:index+1,sha256:String(index%10).repeat(64)}))};
const github=()=>({tag_name:expected.tag,target_commitish:expected.sourceCommit,draft:true,prerelease:true,assets:expected.files.map(file=>({name:file.name,size:file.bytes,digest:`sha256:${file.sha256}`,state:'uploaded'}))});

test('draft omitted by the tag endpoint is reused from the authenticated inventory',()=>{
  const draft=github();
  const notFound=()=>{throw Object.assign(new Error('Not found'),{stderr:'gh: Not Found (HTTP 404)'});};
  assert.equal(lookupGitHubRelease(expected.tag,notFound,()=>[{tag_name:'other'},draft]),draft);
  assert.equal(lookupGitHubRelease(expected.tag,notFound,()=>[]),undefined);
  assert.throws(()=>lookupGitHubRelease(expected.tag,notFound,()=>[draft,{...draft}]),/Multiple releases/);
  for(const stderr of ['gh: Not Found (HTTP 404)','gh: Forbidden (HTTP 403)','connection failed']) {
    const failure=Object.assign(new Error(stderr),{stderr});
    assert.throws(()=>lookupGitHubRelease(expected.tag,notFound,()=>{throw failure;}),error=>error===failure);
  }
});

test('release lookup does not reinterpret other failures as a missing draft',()=>{
  const draft=github();
  const unexpectedList=()=>{throw Error('inventory should not be read');};
  assert.equal(lookupGitHubRelease(expected.tag,()=>draft,unexpectedList),draft);
  for(const stderr of ['gh: Forbidden (HTTP 403)','gh: Bad Gateway (HTTP 502)','connection failed']) {
    const failure=Object.assign(new Error(stderr),{stderr});
    assert.throws(()=>lookupGitHubRelease(expected.tag,()=>{throw failure;},unexpectedList),error=>error===failure);
  }
});

test('full manifest-derived inventory replaces fixed nine-file assumptions',()=>{
  validateGitHubRelease(github(),expected,true);
  for(const mutate of [value=>value.assets.pop(),value=>value.assets.push(value.assets[0]),value=>value.assets[0].digest='sha256:bad',value=>value.target_commitish='b'.repeat(40),value=>value.draft=false]){
    const release=github();mutate(release);assert.throws(()=>validateGitHubRelease(release,expected,true));
  }
  const legacy={...expected,files:expected.files.slice(0,9)};
  const release=github();release.assets=release.assets.slice(0,9);validateGitHubRelease(release,legacy,true);
});

test('public proof binds all names, hashes, source and byte counts',()=>{
  const proof={...expected,passed:true};validatePublicProof(proof,expected);
  assert.throws(()=>validatePublicProof({...proof,files:proof.files.slice(1)},expected));
  assert.throws(()=>validatePublicProof({...proof,files:proof.files.map(()=>proof.files[0])},expected));
  assert.throws(()=>validatePublicProof({...proof,passed:false},expected));
  assert.throws(()=>validatePublicProof({...proof,sourceCommit:'b'.repeat(40)},expected));
});

test('release record includes every accepted file without local paths',()=>{
  const record=publicationRecord(expected,1234);
  assert.equal(record.assets.length,11);assert.equal(record.commit,expected.sourceCommit);
  assert.equal(record.assets[10].path,'assets/asset-10');assert.equal(record.published_at,1234);
  assert.equal(recordFrom(`Reading release\n${JSON.stringify(record)}\nFinished`).tag,expected.tag);
  assert.deepEqual(recordFrom('x {"note":"a } and \\"{\\"","nested":{"ok":true}} trailing'),{note:'a } and "{"',nested:{ok:true}});
  assert.throws(()=>recordFrom('no JSON'));assert.throws(()=>recordFrom('{"incomplete":'));
});

test('previous release proof constrains publisher and established tree',()=>{
  const proof={passed:true,tag:'v0.1.1-alpha.1',sourceCommit:'b'.repeat(40),releaseTree:'releases/iris-market',versionNhash:'nhash1qqqqqq',releaseRecordURL:'https://upload.iris.to/npub1qqqqqq/releases%2Firis-market/v0.1.1-alpha.1/release.json'};
  assert.equal(previousRelease(proof).owner,'npub1qqqqqq');
  for(const mutation of [{releaseTree:'another-tree'},{versionNhash:'https://other.invalid'},{releaseRecordURL:'https://other.invalid/npub1qqqqqq/file'},{passed:false}])assert.throws(()=>previousRelease({...proof,...mutation}));
});

test('an outdated version list is not extended',()=>{
  const old='Directory contents:\n  [dir] latest -> nhash1aaaa (0 bytes)\n  [dir] v0.1.4-alpha.15 -> nhash1bbbb (0 bytes)\n\nTree node info:\n    [1] v0.1.5-alpha.1 -> 00 (0 bytes)';
  requireListed(old,'v0.1.4-alpha.15');
  for(const tag of ['v0.1.5-alpha.1','v0.1.4-alpha.1'])assert.throws(()=>requireListed(old,tag),/lacks v0/);
});

test('hashtree publication does not require a prior GitHub release proof but rejects a tampered one',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'iris-market-optional-gh-'));
  try {
    const missing=path.join(dir,'github-public-download-verification.json');
    assert.equal(await validateOptionalGitHubProof(missing,expected),false);
    await writeFile(missing,JSON.stringify({...expected,passed:true}));
    assert.equal(await validateOptionalGitHubProof(missing,expected),true);
    await writeFile(missing,JSON.stringify({...expected,passed:false}));
    await assert.rejects(()=>validateOptionalGitHubProof(missing,expected),/Public download proof differs/);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('a read is asked again, and its last failure is not hidden',async()=>{
  const answers=[undefined,Error('no answer'),'draft'];let asked=0;
  const read=()=>{const answer=answers[asked++];if(answer instanceof Error)throw answer;return answer;};
  assert.equal(await eventually(read,{wait:0}),'draft');assert.equal(asked,3);
  assert.equal(await eventually(()=>undefined,{tries:2,wait:0}),undefined);
  await assert.rejects(eventually(()=>{throw Error('still down');},{tries:2,wait:0}),/still down/);
});
