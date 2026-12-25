import {build} from 'esbuild'
import {readFile,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {createHash} from 'node:crypto'

/** Add only outputs of this exact build, never stale directory contents. */
export async function buildPwa({root,dest,paths,onDemandPaths=[]}) {
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
  const describe=async list=>{
    const items=[]
    for(const path of [...list].sort()){
      const bytes=await readFile(resolve(dest,path));items.push({path,bytes:bytes.length,sha256:digest(bytes)})
    }
    return items
  }
  const assets=await describe(paths),onDemand=await describe(onDemandPaths)
  const totalBytes=[...assets,...onDemand].reduce((total,asset)=>total+asset.bytes,0)
  if(assets.length+onDemand.length>256||totalBytes>24*1024*1024)throw new Error('Offline app shell exceeds its bounded cache')
  const options={absWorkingDir:root,entryPoints:[resolve(root,'src/service-worker.ts')],bundle:true,minify:true,format:'esm',target:'es2022',write:false,define:{__MARKET_SHELL__:JSON.stringify(assets),__MARKET_ONDEMAND__:JSON.stringify(onDemand),__MARKET_REVISION__:JSON.stringify('0'.repeat(64))}}
  const provisional=await build(options),revision=digest(Buffer.concat([Buffer.from(JSON.stringify(assets)),Buffer.from(JSON.stringify(onDemand)),provisional.outputFiles[0].contents]))
  const final=await build({...options,define:{...options.define,__MARKET_REVISION__:JSON.stringify(revision)}})
  await writeFile(resolve(dest,'sw.js'),final.outputFiles[0].contents)
  return{revision,assets:assets.length,bytes:assets.reduce((total,asset)=>total+asset.bytes,0),onDemandAssets:onDemand.length,onDemandBytes:onDemand.reduce((total,asset)=>total+asset.bytes,0)}
}
