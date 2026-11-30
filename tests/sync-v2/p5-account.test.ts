import {test,expect} from 'bun:test';
import {createHash,randomBytes} from 'node:crypto';
import {p5Fixture,dirtyRollback} from './p5-fixture';
import {canonical,entityKey,parseCanonicalJson} from '../../src/sync-v2/protocol';
import {idKey,scope} from './fixture';
import {captureChoice} from '../../src/sync-v2/state';
import {fromWire} from '../../src/sync-v2/business';
import {rssArticleId,rssSourceKey} from '../../src/cloud/rss-identity';
const id=()=>randomBytes(16).toString('hex');
test('P5 default closed actions preserve queue edits and pending choice',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const pending=await f.control.pendingChoice(),before=canonical(await f.projection.readState());await expect(f.make(false).chooseCloud(pending!.proof,id())).rejects.toThrow('feature_disabled');expect(canonical(await f.projection.readState())).toBe(before);expect(f.server.choiceCalls).toBe(0);}finally{f.close();}});
test('P5 unavailable merge previews do not resolve local bodies before keeping cloud',async()=>{
 const f=await p5Fixture();
 try{
  await dirtyRollback(f);
  const {WatchAccountControl}=await import('../../src/sync-v2/account-control');
  let resolved=0;
  const control=new WatchAccountControl({...(f.control as any).o,resolveBody:async()=>{resolved++;return null;}});
  const preview=await control.pendingChoice();
  expect(preview?.canMerge).toBe(false);
  expect(resolved).toBe(0);
  await control.chooseCloud(preview!.proof,id());
  expect((await f.projection.readStableState()).pendingChoice).toBeNull();
 }finally{f.close();}
});
test('P5 immediately keeping cloud reuses the rows authenticated for the same choice window',async()=>{
 const f=await p5Fixture();
 try{
  await dirtyRollback(f);
  const preview=await f.control.pendingChoice();
  const candidatePage=f.projection.candidatePage.bind(f.projection),cloudRows=f.projection.cloudRows.bind(f.projection);
  let reads=0;
  f.projection.candidatePage=(...args)=>{reads++;return candidatePage(...args);};
  f.projection.cloudRows=(...args)=>{reads++;return cloudRows(...args);};
  await f.control.chooseCloud(preview!.proof,id());
  expect(reads).toBe(0);
  expect((await f.projection.readStableState()).pendingChoice).toBeNull();
  expect(f.server.acks).toHaveLength(1);
 }finally{f.close();}
});
test('P5 an accepted choice resumes verified rows and advances a saved write plan',async()=>{
 const f=await p5Fixture();
 try{
  await dirtyRollback(f);
  const {CloudChoiceYielded,WatchAccountControl}=await import('../../src/sync-v2/account-control');
  const options=(f.control as any).o;
  let shouldYield=false,recoveryStarted=0;
  const control=new WatchAccountControl({...options,choiceShouldYield:()=>shouldYield,choiceRecoveryBudget:()=>{recoveryStarted++;},business:{...options.business,prepareFeed:f.native.prepareFeed.bind(f.native)}});
  const preview=await control.pendingChoice();
  await expect(control.chooseCloud(preview!.proof,id(),undefined,progress=>{if(progress.done)shouldYield=true;})).rejects.toBeInstanceOf(CloudChoiceYielded);
  expect((await f.projection.readStableState()).pendingChoice).not.toBeNull();
  expect(recoveryStarted).toBe(0);
  shouldYield=false;
  f.projection.candidatePage=async()=>{throw Error('repeated candidate scan');};
  f.projection.cloudRows=async()=>{throw Error('repeated cloud scan');};
  const prepare=f.projection.preparePagedProjection.bind(f.projection);let plans=0;
  f.projection.preparePagedProjection=async(...args)=>{
   if(++plans===1)throw Object.assign(Error('projection_preparing'),{preparation:{phase:'records',offset:32}});
   return prepare(...args);
  };
  const candidateBatch=f.projection.candidateBatch.bind(f.projection);
  let reopenedCandidates=0;
  f.projection.candidateBatch=keys=>{reopenedCandidates+=keys.length;return candidateBatch(keys);};
  const counts:number[]=[];
  await control.resumeCloudChoice(progress=>{counts.push(progress.done);});
  expect(plans).toBe(2);expect(counts[0]).toBeGreaterThan(0);
  expect(recoveryStarted).toBe(1);
  expect(reopenedCandidates).toBe(0);
  expect((await f.projection.readStableState()).pendingChoice).toBeNull();
  expect(f.server.choiceCalls).toBe(1);expect(f.server.acks).toHaveLength(1);
 }finally{f.close();}
});
test('an accepted cloud choice reuses its verified write input on a warm resume',async()=>{
 const f=await p5Fixture();
 try{
  await dirtyRollback(f);
  const {CloudChoiceYielded,WatchAccountControl}=await import('../../src/sync-v2/account-control');
  const options=(f.control as any).o;
  let pause=false;
  const control=new WatchAccountControl({...options,choiceShouldYield:()=>pause,business:{...options.business,prepareFeed:f.native.prepareFeed.bind(f.native)}});
  const preview=await control.pendingChoice();
  const hash=f.projection.inputHasher.bind(f.projection),prepare=f.projection.preparePagedProjection.bind(f.projection);
  let inputs=0,first=true;
  f.projection.inputHasher=()=>{inputs++;return hash();};
  f.projection.preparePagedProjection=(...args)=>{
   if(first){first=false;pause=true;throw Object.assign(Error('projection_preparing'),{preparation:{phase:'spool-ops',offset:64}});}
   return prepare(...args);
  };
  await expect(control.chooseCloud(preview!.proof,'a'.repeat(32))).rejects.toBeInstanceOf(CloudChoiceYielded);
  expect(inputs).toBe(1);
  expect(f.server.acks).toHaveLength(0);
  pause=false;
  await control.resumeCloudChoice();
  expect(inputs).toBe(1);
  expect((await f.projection.readStableState()).pendingChoice).toBeNull();
  expect(f.server.acks).toHaveLength(1);
 }finally{f.close();}
});
test('P5 native replacement reads unchanged candidates in bounded groups',async()=>{
 const f=await p5Fixture();
 try{
  await f.publish();
  const [row]=await f.projection.candidatePage();
  const {meta,state}=row!.candidate;
  const before=await f.projection.readStableState();
  const reads:number[]=[];
  const candidateBatch=f.projection.candidateBatch.bind(f.projection);
  f.projection.candidateBatch=keys=>{reads.push(keys.length);return candidateBatch(keys);};
  expect(await f.native.prepare([{kind:meta.kind,logicalId:meta.logicalId,value:fromWire(meta.kind,meta.payload,state.payload)}],before)).toEqual([]);
  expect(reads).toEqual([1]);
 }finally{f.close();}
});
test('P5 native replacement resolves RSS interactions in a shared scan',async()=>{
 const f=await p5Fixture();
 try{
  const sha=async(value:Uint8Array)=>createHash('sha256').update(value).digest('hex');
  const source='https://synthetic.invalid/rss',links=['https://synthetic.invalid/one','https://synthetic.invalid/two'];
  const sourceId=await rssSourceKey(source,sha);
  f.db.raw.exec('CREATE TABLE channels(id INTEGER PRIMARY KEY,url TEXT); CREATE TABLE articles(id INTEGER PRIMARY KEY,channel_id INTEGER,link TEXT,guid TEXT,dedup_key TEXT)');
  await f.db.execute('INSERT INTO channels VALUES(1,?)',[source]);
  await f.db.execute('INSERT INTO channels VALUES(2,?)',['watchrss://phone-imports']);
  for(const [index,link] of links.entries())await f.db.execute('INSERT INTO articles VALUES(?,1,?,NULL,NULL)',[index+1,link]);
  await f.db.execute('INSERT INTO articles VALUES(3,2,?,NULL,NULL)',['https://synthetic.invalid/private']);
  const records=await Promise.all(links.map(async link=>{
   const articleIdHash=createHash('sha256').update(await rssArticleId(link,sha)).digest('hex');
   return {kind:'rss-state' as const,logicalId:sourceId+':'+articleIdHash,value:{sourceId,articleIdHash,isRead:true,readingPositionChangedAt:1}};
  }));
  const before=await f.projection.readStableState();
  const query=f.db.query.bind(f.db);
  const scanned:number[]=[];
  f.db.query=async(sql,params)=>{
   const rows=await query(sql,params);
   if(sql.startsWith('SELECT a.id,a.link,a.guid,a.dedup_key'))scanned.push(...rows.map(row=>Number(row.id)));
   return rows;
  };
  const actions=await f.native.prepare(records,before);
  expect(actions.filter(s=>s.sql==='UPDATE articles SET is_read=?,reading_progress=? WHERE id=?').map(s=>s.params?.[2])).toEqual([1,2]);
  expect(scanned).toEqual([1,2]);
  expect(f.db.sql.filter(sql=>sql.startsWith('SELECT a.id,a.link,a.guid,a.dedup_key,a.channel_id'))).toHaveLength(2);
 }finally{f.close();}
});
test('P5 cloud choice commits the selected note, unpublished local edit, recovery and ACK',async()=>{
 const f=await p5Fixture();
 try{
  await dirtyRollback(f);
  const pending=await f.control.pendingChoice();
  expect(pending?.canMerge).toBe(false);
  f.server.onAck=async()=>{
   expect((await f.projection.readState()).pendingChoice).toBeNull();
   expect(await f.db.query("SELECT title FROM memo_notes WHERE note_id='n'")).toEqual([{title:'title n'}]);
   expect(await f.db.query("SELECT title FROM memo_notes WHERE note_id!='n' AND deleted=0")).toEqual([{title:'offline edit'}]);
  };
  const count=f.server.events;
  const preparesAtPreview=f.prepares;
  const progress:{done:number;total:number}[]=[];
  const preparationCounts:number[]=[];
  await f.control.chooseCloud(pending!.proof,id(),undefined,value=>{progress.push(value);preparationCounts.push(f.prepares);});
  expect(progress[0]?.done).toBe(0);
  expect(progress[0]?.total).toBeGreaterThan(0);
  expect(progress.at(-1)?.done).toBe(progress[0]?.total);
  expect(preparationCounts.every(count=>count===preparesAtPreview)).toBe(true);
  const s=await f.projection.readStableState();
  expect(s.hasUnsentEdits).toBe(true);
  expect(s.recoveryCopies).toHaveLength(1);
  expect(((await f.recovery.read(s.recoveryCopies![0]!)).changes[0] as any).value.title).toBe('offline edit');
  expect(f.server.events).toBe(count);
  expect(f.server.acks).toHaveLength(1);
  expect(s.activeGeneration).toBe(s.account!.oid);
  const published=await f.publish();
  const signed=parseCanonicalJson(f.server.objects.get(published.account.commitOid)!);
  const rows=await f.projection.cloudRows(signed.body.treeRoot);
  expect(rows.map(r=>r.meta.payload.title).sort()).toEqual(['offline edit','title n']);
 }finally{f.close();}
});
test('P5 local choice publishes resolve-local and preserves original native editing state',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const pending=await f.control.pendingChoice();await f.control.chooseLocal(pending!.proof,id());const s=await f.projection.readStableState(),commit=parseCanonicalJson(f.server.objects.get(s.account!.oid)!);expect(commit.body.operation).toEqual({kind:'resolve-local',rollbackTarget:null,resolvesGeneration:'1'});expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('offline edit');expect(s.pendingChoice).toBeNull();expect(s.hasUnsentEdits).toBe(false);}finally{f.close();}});
test('P5 history restore creates a new rollback commit and applies target to native note',async()=>{const f=await p5Fixture();try{const first=await f.publish();await f.edit('second');const second=await f.publish();const capture=await f.control.captureAccount();await f.control.rollback(first.account.commitOid,capture,id());const s=await f.projection.readStableState(),body=parseCanonicalJson(f.server.objects.get(s.account!.oid)!).body;expect(body.accountParent).toBe(second.account.commitOid);expect(body.operation.rollbackTarget).toBe(first.account.commitOid);expect(body.rollbackGeneration).toBe('1');expect(body.treeRoot).toBe(parseCanonicalJson(f.server.objects.get(first.account.commitOid)!).body.treeRoot);expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('title n');}finally{f.close();}});
for(const mode of ['local-edit','remote-observe','quota','response-loss'] as const)test('P5 cloud '+mode+' retains complete edits and retries safely',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const pending=await f.control.pendingChoice();if(mode==='local-edit')f.server.onChoice=async()=>{await f.edit('new edit');};if(mode==='remote-observe')f.server.onChoice=async()=>{const s=await f.projection.readState();await f.projection.controlUpdate(s,{...s});};if(mode==='quota')f.reserveFails=true;if(mode==='response-loss')f.server.loseChoice=true;const requestId=id();if(mode==='remote-observe'){await f.control.chooseCloud(pending!.proof,requestId);expect((await f.projection.readStableState()).pendingChoice).toBeNull();expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('title n');expect(f.server.choiceCalls).toBe(1);expect(f.server.requests.has(requestId)).toBe(true);expect(f.server.acks).toHaveLength(1);}else{await expect(f.control.chooseCloud(pending!.proof,requestId)).rejects.toThrow();expect((await f.projection.readState()).pendingChoice).not.toBeNull();expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe(mode==='local-edit'?'new edit':'offline edit');expect(f.server.acks).toHaveLength(0);}}finally{f.close();}});
test('P5 copied preview handle and getters fail before native preparation',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const p=await f.control.pendingChoice(),count=f.prepares;await expect(f.control.chooseCloud(Object.freeze({...p!.proof}),id())).rejects.toThrow('choice_stale');expect(f.prepares).toBe(count);}finally{f.close();}});
test('P5 expired history target leaves current native and synchronization state',async()=>{const f=await p5Fixture();try{const first=await f.publish();await f.edit('new');await f.publish();f.server.clock+=604800001;const c=await f.control.captureAccount(),s=canonical(await f.projection.readState());await expect(f.control.rollback(first.account.commitOid,c,id())).rejects.toThrow('snapshot_expired');expect(canonical(await f.projection.readState())).toBe(s);expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('new');}finally{f.close();}});
test('P5 smart merge publishes only the unique planner candidate and updates native derived fields',async()=>{const f=await p5Fixture();try{
 await dirtyRollback(f,async()=>{await f.db.execute('UPDATE memo_notes SET markdown=?,plain_text=?,updated_at=updated_at+1 WHERE note_id=?',['edited\ntext','edited text','n']);await f.scan();});
 const proof=await f.control.pendingChoice();expect(proof?.canMerge).toBe(true);await f.control.chooseMerge(proof!.proof,id());const current=await f.projection.readStableState(),body=parseCanonicalJson(f.server.objects.get(current.account!.oid)!).body;expect(body.operation.kind).toBe('resolve-merge');const note=(await f.db.query('SELECT * FROM memo_notes'))[0]!;expect(note.title).toBe('title n');expect(note.markdown).toBe('edited\ntext');expect(note.content_hash).not.toBe('h');expect(current.pendingChoice).toBeNull();
 }finally{f.close();}});
test('P5 account merge publishes and applies both edits at a shared left boundary',async()=>{
 const f=await p5Fixture();
 try{
  const save=async(markdown:string)=>{
   const hash=createHash('sha256').update(markdown).digest('hex');
   await f.db.execute('UPDATE memo_notes SET markdown=?,plain_text=?,content_hash=?,updated_at=updated_at+1 WHERE note_id=?',
    [markdown,markdown.replaceAll('\n',' '),hash,'n']);
   await f.scan();
  };
  await save('A\nb');
  f.edit=()=>save('a\nb');
  await dirtyRollback(f,()=>save('x\na\nb'));
  const preview=await f.control.pendingChoice();
  expect(preview?.canMerge).toBe(true);
  await f.control.chooseMerge(preview!.proof,id());
  const state=await f.projection.readStableState();
  const published=parseCanonicalJson(f.server.objects.get(f.server.account.commitOid)!);
  expect(published.body.operation.kind).toBe('resolve-merge');
  expect((await f.projection.cloudRows(published.body.treeRoot,'',32))[0]!.state.payload.markdown).toBe('x\nA\nb');
  expect(await f.db.query("SELECT markdown FROM memo_notes WHERE note_id='n'")).toEqual([{markdown:'x\nA\nb'}]);
  expect(state.pendingChoice).toBeNull();
  expect(state.hasUnsentEdits).toBe(false);
  expect(f.server.acks).toHaveLength(1);
 }finally{f.close();}
});
test('P5 account merge rejects distinct full bodies on an empty ancestor',async()=>{
 const f=await p5Fixture();
 try{
  const local='本地😀\n',cloud='云端𐐀\n';
  const save=async(markdown:string)=>{
   const hash=createHash('sha256').update(markdown).digest('hex');
   await f.db.execute('UPDATE memo_notes SET markdown=?,plain_text=?,content_hash=?,updated_at=updated_at+1 WHERE note_id=?',
    [markdown,markdown.replaceAll('\n',' '),hash,'n']);
   await f.scan();
  };
  await save(cloud);
  f.edit=()=>save('');
  await dirtyRollback(f,()=>save(local));
  const before=await f.projection.readStableState();
  const noteKey=entityKey(idKey,scope.repoId,'note','n');
  expect((await f.projection.editBases(before))[noteKey]!.markdown).toBe('');
  const preview=(await f.control.pendingChoice())!;
  const accountOid=f.server.account.commitOid;
  expect(preview.canMerge).toBe(false);
  expect(preview.reason).toBe('note_conflict');
  await expect(f.control.chooseMerge(preview.proof,id())).rejects.toThrow('merge_unavailable');
  expect(f.server.account.commitOid).toBe(accountOid);
  const commit=parseCanonicalJson(f.server.objects.get(accountOid)!);
  expect((await f.projection.cloudRows(commit.body.treeRoot,'',32))[0]!.state.payload.markdown).toBe(cloud);
  expect(await f.db.query("SELECT markdown FROM memo_notes WHERE note_id='n'")).toEqual([{markdown:local}]);
  const after=await f.projection.readStableState();
  expect(after.pendingChoice).not.toBeNull();
  expect(after.hasUnsentEdits).toBe(true);
  expect(f.server.acks).toHaveLength(0);
 }finally{f.close();}
});
test('P5 cloud response loss resumes the durable original intent after controller reopen',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const p=await f.control.pendingChoice(),requestId=id();f.server.loseChoice=true;await expect(f.control.chooseCloud(p!.proof,requestId)).rejects.toThrow('choice_response_lost');expect((await f.projection.readState()).cloud.pendingCloudChoice.requestId).toBe(requestId);await f.make().resumeCloudChoice();expect(f.server.choiceCalls).toBe(1);expect((await f.projection.readStableState()).pendingChoice).toBeNull();expect(f.server.acks).toHaveLength(1);}finally{f.close();}});
test('P5 explicit publication preserves the authenticated index signing fingerprint',async()=>{
 const f=await p5Fixture();
 try{
  await dirtyRollback(f);
  const fingerprint='b'.repeat(64);
  const control=f.make(true,async()=>({window:await f.http.negotiate([],[]),fingerprint}));
  const preview=await control.pendingChoice();
  await control.chooseLocal(preview!.proof,id());
  expect((await f.projection.readStableState()).cloud.current).toMatchObject({
   commitOid:f.server.account.commitOid,signingFingerprint:fingerprint,
  });
  expect(await f.reader.pull(f.server.window(),false,fingerprint)).toMatchObject({checkpointHit:true});
 }finally{f.close();}
});
test('P5 local response loss keeps newer edits and reopens a fresh choice',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const p=await f.control.pendingChoice();f.server.losePublish=true;await expect(f.control.chooseLocal(p!.proof,id())).rejects.toThrow('synthetic_response_lost');await f.edit('new tail');await expect(f.make().resumePublication()).rejects.toThrow('choice_stale');const s=await f.projection.readStableState();expect(s.hasUnsentEdits).toBe(true);expect(s.pendingChoice).not.toBeNull();expect(s.cloud.pendingPublish).toBeNull();expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('new tail');}finally{f.close();}});
test('P5 N07 expiry and explicit recovery restore use stable copy identity',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const p=await f.control.pendingChoice();await f.control.chooseCloud(p!.proof,id());const copies=await f.control.recoveryCopies();expect(copies).toHaveLength(1);await f.control.restoreRecovery(copies[0]!.copyId);expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('offline edit');expect((await f.projection.readStableState()).hasUnsentEdits).toBe(true);f.server.clock+=604800000;expect(await f.control.recoveryCopies()).toEqual([]);expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('offline edit');}finally{f.close();}});
test('P5 30 seeded concurrent confirm edit observation and controller-reopen rounds',async()=>{let seed=0x5043;for(let round=0;round<30;round++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;const mode=seed%4,f=await p5Fixture();try{await dirtyRollback(f);const proof=(await f.control.pendingChoice())!.proof;if(mode===0){const results=await Promise.allSettled([f.control.chooseCloud(proof,id()),f.control.chooseCloud(proof,id())]);expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect((await f.projection.readStableState()).recoveryCopies).toHaveLength(1);}else if(mode===1){f.server.onChoice=async()=>{await f.edit('retained '+round);};await expect(f.control.chooseCloud(proof,id())).rejects.toThrow('choice_stale');expect((await f.projection.readStableState()).hasUnsentEdits).toBe(true);}else if(mode===2){f.server.onChoice=async()=>{const s=await f.projection.readState();await f.projection.controlUpdate(s,{...s});};const requestId=id();await f.control.chooseCloud(proof,requestId);expect((await f.projection.readStableState()).pendingChoice).toBeNull();expect(f.server.choiceCalls).toBe(1);expect(f.server.requests.has(requestId)).toBe(true);expect(f.server.acks).toHaveLength(1);}else{f.server.loseChoice=true;await expect(f.control.chooseCloud(proof,id())).rejects.toThrow('choice_response_lost');await f.make().resumeCloudChoice();expect(f.server.choiceCalls).toBe(1);expect((await f.projection.readStableState()).pendingChoice).toBeNull();}}finally{f.close();}}},180000);
test('P5 repeated real rollback actions retain a monotonic generation and permanent headers',async()=>{const f=await p5Fixture();try{const first=await f.publish();await f.edit('second target');const second=await f.publish();await f.control.rollback(first.account.commitOid,await f.control.captureAccount(),id());expect((await f.projection.readStableState()).rollbackGeneration).toBe('1');await f.edit('third');await f.publish();await f.control.rollback(second.account.commitOid,await f.control.captureAccount(),id());const s=await f.projection.readStableState();expect(s.rollbackGeneration).toBe('2');expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('second target');expect(await f.projection.readHeader(first.account.commitOid)).not.toBeNull();expect(await f.projection.readHeader(second.account.commitOid)).not.toBeNull();}finally{f.close();}});
test('P5 write gate shutdown preserves a response-lost signed publication and all edits',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);f.server.losePublish=true;await expect(f.control.chooseLocal((await f.control.pendingChoice())!.proof,id())).rejects.toThrow('synthetic_response_lost');const before=await f.projection.readState(),request=canonical(before.cloud.pendingPublish.request);await f.control.setWriteGates({history_restore:false,choice_apply:false});await expect(f.control.resumePublication()).rejects.toThrow('feature_disabled');expect(canonical((await f.projection.readState()).cloud.pendingPublish.request)).toBe(request);expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('offline edit');expect((await f.control.settings()).choice_apply).toBe(false);}finally{f.close();}});
test('P5 missing target body proof retains native rows and the current account',async()=>{const f=await p5Fixture();try{const first=await f.publish();await f.edit('retained current');await f.publish();const before=canonical(await f.projection.readState()),control=new (await import('../../src/sync-v2/account-control')).WatchAccountControl({...(f.control as any).o,business:{...(f.control as any).o.business,verifyBody:async()=>{throw Error('closure_incomplete');}}});await expect(control.rollback(first.account.commitOid,await control.captureAccount(),id())).rejects.toThrow('closure_incomplete');expect(canonical(await f.projection.readState())).toBe(before);expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('retained current');}finally{f.close();}});

test('P5 reopening a stale cloud intent permits local choice and retains the newer edit',async()=>{const f=await p5Fixture();try{await dirtyRollback(f);const p=await f.control.pendingChoice();f.server.onChoice=async()=>{await f.edit('newer retained edit');};await expect(f.control.chooseCloud(p!.proof,id())).rejects.toThrow('choice_stale');const reopened=f.make(),fresh=await reopened.pendingChoice();expect((await f.projection.readState()).cloud.pendingCloudChoice).toBeNull();await reopened.chooseLocal(fresh!.proof,id());expect((await f.db.query('SELECT title FROM memo_notes'))[0]!.title).toBe('newer retained edit');expect((await f.projection.readStableState()).pendingChoice).toBeNull();}finally{f.close();}});
