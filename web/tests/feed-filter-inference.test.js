import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {createVocabularyCaseNormalizer} from '../src/feed-filter/vocabulary-casing.ts'

// Substitute only the two model/runtime imports. Run the production prompt,
// token budgeting, answer validation and tensor cleanup without a model download.
export const env = {backends:{onnx:{wasm:{}}}}
export const RUNTIME = {mjs:'runtime.mjs'}, CPU_RUNTIME = RUNTIME
export const loadRuntimeBinary = async () => new Uint8Array()
let prompt, answer, released, lastPair, vocab = new Map()
const tokenizer = (text, options) => {
  if (options?.text_pair !== undefined) lastPair = [text, options.text_pair]
  return {input_ids:{dims:[1,1]}, dispose(){ released.push('inputs') }}
}
tokenizer.unk_token_id = 3
tokenizer.convert_tokens_to_ids = tokens => tokens.map(token => vocab.get(token) ?? tokenizer.unk_token_id)
tokenizer.encode = text => {
  const word = text.trim().toLowerCase()
  if (word === 'yes' || word === 'no') return [word === 'yes' ? 1 : 2]
  return [...new TextEncoder().encode(text)]
}
tokenizer.decode = ids => ids.length === 1 ? answer : 'shortened listing'
tokenizer.apply_chat_template = messages => (prompt=messages[1].content)
export const AutoTokenizer = {from_pretrained:async()=>tokenizer}
// Token 0 ("unclear") has the largest logit. Restricting the denominator
// to yes/no alone would report a strong negative for that answer.
let modelLogits = null
const fakeModel = async () => ({
  logits: modelLogits ?? {dims:[1,1,3],data:answer==='unclear' ? [12,-6,-1] : answer==='no' ? [-6,-1,12] : [-6,12,-1]},
  dispose(){ released.push('output') }
})
fakeModel.dispose = async () => {}
fakeModel.generate = async () => ({tolist:()=>[[0,1]], dispose(){ released.push('output') }})
export const AutoModelForCausalLM = {from_pretrained:async()=>fakeModel}
export const AutoModelForSequenceClassification = AutoModelForCausalLM

test('vocabulary case normalizer restores cased whole tokens without clobbering existing or sentence-initial casing', () => {
  const tokens = new Map([
    ['▁Madeira', 51803],
    ['▁Helsinki', 22540],
    ['▁Tokyo', 7316],
    ['▁TOKYO', 61822],
    ['▁AI', 5536],
    ['▁Ai', 21292],
    ['▁SSD', 17938],
    ['▁SSDs', 57634],
    ['▁LL', 15000],
    ['▁bicycle', 4200],
    ['▁mirrorless', 18000],
    ['▁apple', 1200],
    ['▁Apple', 1400],
    ['▁led', 1379],
    ['▁LED', 4546],
    ['▁This', 200],
    ['▁item', 300],
    ['▁is', 400],
    ['▁Homemade', 9000],
  ])
  const normalize = createVocabularyCaseNormalizer({
    unk_token_id: 3,
    convert_tokens_to_ids: list => list.map(piece => tokens.get(piece) ?? 3),
  })
  assert.equal(normalize('This item is madeira.'), 'This item is Madeira.')
  assert.equal(normalize('This item is MADEIRA.'), 'This item is Madeira.')
  assert.equal(normalize('This item is ｍａｄｅｉｒａ.'), 'This item is Madeira.')
  assert.equal(normalize("madeira's madeira-style helsinki tokyo"), "Madeira's Madeira-style Helsinki Tokyo")
  assert.equal(normalize('ai ssd ssds'), 'AI SSD SSDs')
  assert.equal(normalize('BICYCLE'), 'bicycle')
  assert.equal(normalize('Mirrorless Apple apple led LED Madeira'), 'Mirrorless Apple apple led LED Madeira')
  assert.equal(normalize("i'll we'll j'ai piccalilli"), "i'll we'll j'ai piccalilli")
  assert.equal(createVocabularyCaseNormalizer({})('madeira'), 'madeira')
})

test('DeBERTa classification normalizes both condition and listing casing against its vocabulary', async t => {
  const hook=registerHooks({resolve(name,context,next){
    if(context.parentURL?.endsWith('/feed-filter/inference.ts') &&
       (name==='@huggingface/transformers'||name==='./runtime.ts')) return {url:import.meta.url,shortCircuit:true}
    return next(name,context)
  }})
  t.after(()=>hook.deregister())
  vocab = new Map([['▁Madeira', 51803], ['▁Homemade', 9000], ['▁This', 200], ['▁item', 300], ['▁is', 400]])
  modelLogits = {dims:[1,4], data:[4, -2, -1, -2]}
  t.after(() => { vocab = new Map(); modelLogits = null; lastPair = undefined })
  const {loadModel,classifyListing,disposeModel}=await import('../src/feed-filter/inference.ts')
  t.after(disposeModel)
  await loadModel('deberta','wasm')
  released=[]; lastPair=undefined
  const result = await classifyListing('This item is madeira.', 'Item for sale: handmade madeira wine.')
  assert.deepEqual(lastPair, ['Item for sale: handmade Madeira wine.', 'This item is Madeira.'])
  assert.ok(result.score < 0.01)
  assert.deepEqual(released, ['output', 'inputs'])
})

test('Qwen budgets actual tokens and requires an explicit yes or no before caching a decision',async t=>{
  const hook=registerHooks({resolve(name,context,next){
    if(context.parentURL?.endsWith('/feed-filter/inference.ts') &&
       (name==='@huggingface/transformers'||name==='./runtime.ts')) return {url:import.meta.url,shortCircuit:true}
    return next(name,context)
  }})
  t.after(()=>hook.deregister())
  const gpu=Object.getOwnPropertyDescriptor(navigator,'gpu')
  Object.defineProperty(navigator,'gpu',{configurable:true,value:{requestAdapter:async()=>({})}})
  t.after(()=>gpu ? Object.defineProperty(navigator,'gpu',gpu) : delete navigator.gpu)
  const {loadModel,classifyListing,disposeModel}=await import('../src/feed-filter/inference.ts')
  t.after(disposeModel)
  await loadModel('qwen35','webgpu')
  await t.test('unrelated output cannot silently hide a listing',async()=>{
    released=[];answer='unclear'
    await assert.rejects(classifyListing('chair','pine chair'),/yes or no/)
    assert.deepEqual(released,['output','inputs'])
  })
  await t.test('multibyte listings are shortened by token count',async()=>{
    for (const [text,score] of [['Yes!',1],['no',0]]) {
      released=[];answer=text
      const result=await classifyListing('chair','椅'.repeat(500))
      assert.equal(result.truncated,true)
      assert.match(prompt,/shortened listing/)
      assert.equal(result.score,score)
      assert.deepEqual(released,['output','inputs'])
    }
  })
})
