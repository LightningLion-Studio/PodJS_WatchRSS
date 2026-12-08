import {expect,test} from 'bun:test';
import {SQL_SITES,sqlRequestSite,sqlSite} from '../../src/diagnostics/sql-sites';

test('sync SQL publishes dedicated statement families',()=>{
 expect(SQL_SITES[sqlSite('SELECT entity_key FROM syncv2_candidates')]).toBe('sync.v2');
 expect(SQL_SITES[sqlRequestSite({statements:[
  {sql:'CREATE TABLE IF NOT EXISTS sync3_watch_adoption (scope TEXT PRIMARY KEY)'},
  {sql:'INSERT INTO sync3_watch_adoption VALUES (?)'},
 ]})]).toBe('sync.v3.watch');
 expect(SQL_SITES[sqlSite('CREATE INDEX syncv2_changes_by_entity ON syncv2_change_log(scope,entity_key)')]).toBe('schema');
});
