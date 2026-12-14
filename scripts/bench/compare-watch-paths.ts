// Use the same workload module for both checkouts, including older revisions
// that do not yet have the fixture. Each process runs in a fresh QuickJS VM.
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {frameworkRoot} from '../framework-path';

const arg=(name:string,fallback?:string)=>{
 const value=process.argv.find(item=>item.startsWith('--'+name+'='))?.slice(name.length+3)??fallback;
 if(!value)throw Error('Missing --'+name+'=...');
 return value;
};
const rounds=Number(arg('runs','6'));
if(!Number.isSafeInteger(rounds)||rounds<1)throw Error('Invalid run count');
const out=resolve(arg('out'));
const fixture=resolve(import.meta.dir,'watch-hot-paths.ts');
const variants={
 before:{app:resolve(arg('before-app')),framework:resolve(arg('before-framework'))},
 after:{app:resolve(import.meta.dir,'../..'),framework:resolve(arg('framework',frameworkRoot))},
};
type Variant=keyof typeof variants;
const runner=(v:Variant)=>arg(v+'-runner',resolve(variants[v].framework,'target/release/examples/service-bench'));
const order:Variant[]=['before','after'];
for(const v of order)if(!await Bun.file(runner(v)).exists())throw Error('Build the service-bench example first in '+variants[v].framework);
mkdirSync(out);

for(const v of order){
 const {app,framework}=variants[v];
 const root=resolve(framework,'packages/framework');
 const pkg=await Bun.file(resolve(root,'package.json')).json();
 const aliases=new Map<string,string>();
 for(const [name,file] of Object.entries(pkg.exports)){
  if(typeof file==='string')aliases.set('@podjs/framework'+name.slice(1),resolve(root,file));
 }
 const bundle=await Bun.build({entrypoints:[fixture],target:'browser',format:'iife',conditions:['browser'],
  plugins:[{name:'checkout',setup(build){
   build.onResolve({filter:/^@podjs\/framework(?:\/|$)/},args=>{
    const path=aliases.get(args.path);
    if(!path)throw Error('No framework export for '+args.path);
    return {path};
   });
   build.onResolve({filter:/^\.\.\/\.\.\/src\//},args=>{
    if(args.importer===fixture)return {path:resolve(app,args.path.slice(6)+'.ts')};
   });
  }}]});
 if(!bundle.success)throw Error(bundle.logs.join('\n'));
 await Bun.write(resolve(out,v+'.js'),bundle.outputs[0]!);
}

type Sample={name:string;ms:number[];digest:string;counters?:Record<string,number>};
function median(values:number[]){
 const sorted=values.slice().sort((a,b)=>a-b);
 return (sorted[Math.floor((sorted.length-1)/2)]!+sorted[Math.floor(sorted.length/2)]!)/2;
}
const summary=[];
for(const mode of ['native','portable']){
 const pairs=new Map<string,{digest:string;before:Sample[];after:Sample[]}>();
 for(let i=0;i<rounds;i++)for(const v of (i%2?order.slice().reverse():order)){
  const env:NodeJS.ProcessEnv={...process.env,PODJS_BENCH_PORTABLE:mode==='portable'?'1':'0'};
  delete env.PODJS_BENCH_KV_DIR;
  const run=Bun.spawnSync([runner(v),resolve(out,v+'.js')],{env});
  const raw=run.stdout.toString();
  await Bun.write(resolve(out,[mode,i+1,v].join('-')+'.jsonl'),raw);
  if(!run.success)throw Error(run.stderr.toString()||raw);
  const seen=new Set<string>();
  for(const line of raw.trim().split('\n')){
   const row=JSON.parse(line);
   if(row.phase==='host.summary')continue;
   if(!row.name||!row.digest||!Array.isArray(row.ms)||row.ms.length!==5||!row.ms.every(Number.isFinite))throw Error('Invalid measurement: '+line);
   if(seen.has(row.name))throw Error('Duplicate workload: '+row.name);
   seen.add(row.name);
   if(!pairs.has(row.name))pairs.set(row.name,{digest:row.digest,before:[],after:[]});
   const pair=pairs.get(row.name)!;
   if(pair.digest!==row.digest)throw Error('Different output for '+mode+' '+row.name);
   pair[v].push(row);
  }
  if(!seen.size)throw Error('No measurements in '+v);
 }
 for(const [name,pair] of pairs){
  if(pair.before.length!==rounds||pair.after.length!==rounds)throw Error('Missing samples for '+name);
  const [beforeMs,afterMs]=order.map(v=>median(pair[v].map(sample=>median(sample.ms))));
  summary.push({mode,name,beforeMs,afterMs,digest:pair.digest,beforeCounters:pair.before[0]?.counters,afterCounters:pair.after[0]?.counters});
  console.log([mode,name,beforeMs!.toFixed(3),afterMs!.toFixed(3),pair.digest].join('\t'));
 }
}
await Bun.write(resolve(out,'summary.json'),JSON.stringify(summary,null,2)+'\n');
