import {expect,test} from 'bun:test';
import {resolve} from 'node:path';

test('watch SQL runs without SQLite JSON extensions',async()=>{
 const root=resolve(import.meta.dir,'..');
 const sources=['src/**/*.{ts,tsx}','android/**/*.{java,kt,sql}'];
 // Scan source text so SQL assembled from fragments is checked too.
 const jsonCall=/\b(?:json_[a-z0-9_]+|jsonb(?:_[a-z0-9_]+)?)\s*\(/gi;
 const matches:string[]=[];
 for(const pattern of sources)for await(const path of new Bun.Glob(pattern).scan({cwd:root})){
  if(path.split('/').some(segment=>segment==='build'||segment==='.gradle'))continue;
  const source=await Bun.file(resolve(root,path)).text();
  for(const match of source.matchAll(jsonCall))matches.push(`${path}:${source.slice(0,match.index).split('\n').length}: ${match[0]}`);
 }
 expect(matches.sort()).toEqual([]);
});
