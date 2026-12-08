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
  const boundedSql=db.sql.at(-1)!;
  expect(await store.publicationKeys('b',10,['note'],true,[lower,upper])).toEqual(['e']);
  expect(await store.publicationKeys('',10,['note'],false,[lower,upper])).toEqual(['b']);
  expect(await store.publicationKeys('',10,['note'],false)).toEqual(['b']);
  const unboundedSql=db.sql.at(-1)!;
  const boundedPlan=await db.query('EXPLAIN QUERY PLAN '+boundedSql,[scopeKey,lower.padStart(20,'0'),upper.padStart(20,'0'),'',libraryId,scope.repoId,'note',libraryId,scope.repoId,1]);
  const boundedDetails=boundedPlan.map(row=>String(row.detail));
  expect(boundedDetails.some(detail=>detail.includes('syncv2_changes_by_revision'))).toBe(true);
  expect(boundedDetails.some(detail=>detail.includes('syncv2_identity_by_entity'))).toBe(true);
  const unboundedPlan=await db.query('EXPLAIN QUERY PLAN '+unboundedSql,[scopeKey,'',libraryId,scope.repoId,'note',10]);
  const unboundedDetails=unboundedPlan.map(row=>String(row.detail));
  expect(unboundedDetails.some(detail=>detail.includes('syncv2_candidates'))).toBe(true);
  expect(unboundedDetails.some(detail=>detail.includes('syncv2_identity_by_entity'))).toBe(true);
  expect(unboundedDetails.join('\n')).not.toContain('TEMP B-TREE');
 }finally{db.close();}
});

test('publicationKeys uses revision index for sparse ranges with deduplication and filtering',async()=>{
 const db=new SqlFixture();
 try{
  const store=db.store();
  await store.initialize();
  const scopeKey=canonical(scope);
  // Seed 200 candidates, only 3 of which change in the sparse revision window (1000, 1005].
  const stmts=[];
  for(let i=0;i<200;i++){
   const key=`k${String(i).padStart(4,'0')}`;
   stmts.push({sql:'INSERT INTO syncv2_candidates VALUES (?,?,?,0,0,0,?)',params:[scopeKey,key,'{}','1']});
   stmts.push({sql:'INSERT INTO syncv2_identity_map VALUES (?,?,?,?,?,2)',params:[libraryId,scope.repoId,i%2===0?'note':'book',key,key]});
  }
  // Multiple change log rows for k0010, one for k0050 (book, filtered out for note), one for k0120 (note), one for deleted/missing candidate.
  stmts.push(
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,'1000','k0002','{}']}, // at lower bound (excluded)
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,'1001','k0010','{}']},
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,'1002','k0010','{}']}, // duplicate entity_key in range
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,'1003','k0051','{}']}, // book (wrong kind)
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,'1004','k0120','{}']},
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,'1005','missing-cand','{}']}, // not in candidates
   {sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,'1006','k0150','{}']}, // above upper bound
  );
  await db.transaction(stmts);
  expect(await store.publicationKeys('',1,['note'],false,['1000','1005'])).toEqual(['k0010']);
  const sql=db.sql.at(-1)!;
  expect(await store.publicationKeys('k0010',10,['note'],false,['1000','1005'])).toEqual(['k0120']);
  expect(await store.publicationKeys('k0120',10,['note'],false,['1000','1005'])).toEqual([]);
  const plan=await db.query('EXPLAIN QUERY PLAN '+sql,[scopeKey,'1000'.padStart(20,'0'),'1005'.padStart(20,'0'),'',libraryId,scope.repoId,'note',1]);
  expect(plan.map(r=>String(r.detail)).some(d=>d.includes('syncv2_changes_by_revision'))).toBe(true);
 }finally{db.close();}
});

test('publicationKeys switches to candidate PK + syncv2_changes_by_entity with no TEMP B-TREE for dense revision ranges',async()=>{
 const db=new SqlFixture();
 try{
  const store=db.store();
  await store.initialize();
  const scopeKey=canonical(scope);
  // Seed 320 candidates all modified in (0, 320] to exceed the sparse threshold (256).
  const stmts=[];
  const expectedNotes:string[]=[];
  for(let i=0;i<320;i++){
   const key=`d${String(i).padStart(4,'0')}`;
   const kind=i%2===0?'note':'book';
   if(kind==='note')expectedNotes.push(key);
   stmts.push({sql:'INSERT INTO syncv2_candidates VALUES (?,?,?,0,0,0,?)',params:[scopeKey,key,'{}','1']});
   stmts.push({sql:'INSERT INTO syncv2_identity_map VALUES (?,?,?,?,?,2)',params:[libraryId,scope.repoId,kind,key,key]});
   stmts.push({sql:'INSERT INTO syncv2_change_log VALUES (?,?,?,?)',params:[scopeKey,String(i+1),key,'{}']});
  }
  await db.transaction(stmts);
  const collected:string[]=[];
  let after='',denseSql='';
  for(;;){
   const page=await store.publicationKeys(after,24,['note'],false,['0','320']);
   if(!denseSql)denseSql=db.sql.at(-1)!;
   if(!page.length)break;
   collected.push(...page);
   after=page.at(-1)!;
  }
  expect(collected).toEqual(expectedNotes);
  const plan=await db.query('EXPLAIN QUERY PLAN '+denseSql,[scopeKey,'','0'.padStart(20,'0'),'320'.padStart(20,'0'),libraryId,scope.repoId,'note',24]);
  const details=plan.map(r=>String(r.detail));
  expect(details.some(d=>d.includes('syncv2_candidates'))).toBe(true);
  expect(details.some(d=>d.includes('syncv2_changes_by_entity'))).toBe(true);
  expect(details.some(d=>d.includes('syncv2_identity_by_entity'))).toBe(true);
  expect(details.join('\n')).not.toContain('TEMP B-TREE');
 }finally{db.close();}
});

test('WatchProjectionStore.initialize recovers from concurrent duplicate column on syncv2_write_gates',async()=>{
 const db=new SqlFixture();
 try{
  // Create a legacy syncv2_write_gates table without control_revision.
  await db.transaction([{sql:'CREATE TABLE syncv2_write_gates(scope TEXT PRIMARY KEY,history_restore INTEGER NOT NULL,choice_apply INTEGER NOT NULL)'}]);
  const origQuery=db.query.bind(db);
  let raced=false;
  db.query=async(sql:string,params?:readonly unknown[])=>{
   const rows=await origQuery(sql,params);
   if(!raced&&sql==='PRAGMA table_info(syncv2_write_gates)'){
    raced=true;
    // Simulate a concurrent opener adding control_revision right after PRAGMA table_info returns.
    await db.transaction([{sql:"ALTER TABLE syncv2_write_gates ADD COLUMN control_revision TEXT NOT NULL DEFAULT '0'"}]);
   }
   return rows;
  };
  const store=db.store();
  await store.initialize();
  expect(raced).toBe(true);
  const cols=await origQuery('PRAGMA table_info(syncv2_write_gates)');
  expect(cols.some(r=>r.name==='control_revision')).toBe(true);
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
