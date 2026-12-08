import {expect,test} from 'bun:test';
import {canonical} from '../../src/sync-v2/protocol';
import {SqlFixture,cipher,libraryId,scope} from './fixture';

test('publication pages use keyed probes and respect the unsigned revision window',async()=>{
 const db=new SqlFixture();
 try{
  const store=db.store();
  await store.initialize();
  const scopeKey=canonical(scope);
  const otherScope=canonical({...scope,libraryEpoch:'2'});
  const lower='9223372036854775808',upper='18446744073709551614',tooNew='18446744073709551615';
  await db.transaction([
   ...['a','b','c','d','e','f','g'].map(key=>({
    sql:'INSERT INTO syncv2_candidates VALUES (?,?,?,0,0,0,?)',params:[scopeKey,key,'{}','1'],
   })),
   ...([['a',lower],['b',upper],['c',upper],['d',tooNew],['e',upper],['e','9223372036854775809'],['missing',upper]] as const).map(([key,revision])=>({
    sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,revision,key,'{}'],
   })),
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[otherScope,upper,'f','{}']},
   ...([['b','note'],['b','book'],['c','book']] as const).map(([key,kind])=>({
    sql:'INSERT INTO syncv2_identity_map VALUES (?,?,?,?,?,2)',params:[libraryId,scope.repoId,kind,key,key],
   })),
  ]);
  expect(await store.publicationKeys('',1,['note'],true,[lower,upper])).toEqual(['b']);
  const sql=db.sql.at(-1)!;
  expect(await store.publicationKeys('b',10,['note'],true,[lower,upper])).toEqual(['e']);
  expect(await store.publicationKeys('',10,['note'],false,[lower,upper])).toEqual(['b']);
  expect(await store.publicationKeys('',10,['note'],false)).toEqual(['b']);
  const plan=await db.query('EXPLAIN QUERY PLAN '+sql,[scopeKey,'',lower.padStart(20,'0'),upper,libraryId,scope.repoId,'note',libraryId,scope.repoId,1]);
  const details=plan.map(row=>String(row.detail));
  expect(details.some(detail=>detail.includes('syncv2_changes_by_entity')&&detail.includes('entity_key=?'))).toBe(true);
  expect(details.some(detail=>detail.includes('syncv2_identity_by_entity'))).toBe(true);
  expect(details.join('\n')).not.toContain('TEMP B-TREE');
 }finally{db.close();}
});

test('candidate batches split large replies at the SQL bridge limit',async()=>{
 const db=new SqlFixture();
 try{
  const store=db.store();
  await store.initialize();
  const keys=['a','b','c','d'];
  const value={markdown:'a'.repeat(180*1024)};
  for(const id of keys){
   const aad=canonical({domain:'wrss.sync.v2/local-projection',version:2,scope,libraryId,purpose:'candidate',id});
   const body=await cipher.seal(aad,value);
   await db.execute('INSERT INTO syncv2_candidates VALUES (?,?,?,0,0,0,?)',[canonical(scope),id,body,'1']);
  }
  db.limits={requestBytes:1024*1024,replyBytes:1024*1024};
  const rows=await store.candidateBatch(keys,{remember:false,replyBytes:768*1024});
  expect(rows.map(row=>row.entityKey)).toEqual(keys);
  expect(rows.every(row=>row.candidate.markdown===value.markdown)).toBe(true);
  expect(db.sql.filter(sql=>sql.includes('WITH batch AS')).length).toBe(2);
 }finally{db.close();}
});
