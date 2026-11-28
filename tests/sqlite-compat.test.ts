import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import ts from 'typescript';

const sqlStart=/^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VALUES|WHERE|HAVING|AND|OR|SET|FROM|JOIN|RETURNING)\b/i;
const jsonSql=/\bjson\s*\(|->>?/gi;

function* sqlLiterals(path:string,source:string):Generator<{text:string;offset:number}>{
 if(path.endsWith('.sql')){
  yield {text:source,offset:0};
 }else if(/\.tsx?$/.test(path)){
  const file=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true);
  function* visit(node:ts.Node):Generator<{text:string;offset:number}>{
   if(ts.isStringLiteralLike(node)||ts.isTemplateExpression(node)){
    const offset=node.getStart(file)+1;
    const text=ts.isTemplateExpression(node)?source.slice(offset,node.end-1):node.text;
    if(sqlStart.test(text)||/^\s*(?:json\s*\(|->>?\s*$)/i.test(text))yield {text,offset};
   }
   for(const child of node.getChildren(file))yield* visit(child);
  }
  yield* visit(file);
 }else{
  for(const match of source.matchAll(/"""([\s\S]*?)"""|"((?:\\.|[^"\\])*)"/g)){
   const text=match[1]??match[2]!;
   if(sqlStart.test(text))yield {text,offset:match.index+(match[1]===undefined?1:3)};
  }
 }
}

test('watch SQL runs without SQLite JSON extensions',async()=>{
 const root=resolve(import.meta.dir,'..');
 const sources=['src/**/*.{ts,tsx}','android/**/*.{java,kt,sql}'];
 // Scan source text so SQL assembled from fragments is checked too.
 const jsonCall=/\b(?:json_[a-z0-9_]+|jsonb(?:_[a-z0-9_]+)?)\s*\(/gi;
 const matches:string[]=[];
 for(const pattern of sources)for await(const path of new Bun.Glob(pattern).scan({cwd:root})){
  if(path.split('/').some(segment=>segment==='build'||segment==='.gradle'))continue;
  const source=await Bun.file(resolve(root,path)).text();
  const add=(index:number,token:string)=>matches.push(`${path}:${source.slice(0,index).split('\n').length}: ${token}`);
  for(const match of source.matchAll(jsonCall))add(match.index,match[0]);
  // Restrict the new checks to SQL text so HTTP json() and native lambdas are allowed.
  for(const {text,offset} of sqlLiterals(path,source)){
   for(const match of text.matchAll(jsonSql))add(offset+match.index,match[0]);
  }
 }
 expect(matches.sort()).toEqual([]);
});
