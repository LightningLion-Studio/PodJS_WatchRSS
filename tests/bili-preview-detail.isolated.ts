import { afterEach, expect, mock, test } from 'bun:test';
import { plugin } from 'bun';
import { createRequire } from 'node:module';
import * as solid from 'solid-js';
const {createComponent, createMemo, createRenderEffect, createRoot, mergeProps} = solid;
// The production bundle has one Solid owner graph for route state and the screen.
mock.module(Bun.resolveSync("solid-js", Bun.resolveSync("@podjs/framework/navigation",import.meta.dir)), () => solid);
import { NetworkRecovery } from '../src/network/recovery.ts';
import { NetworkRecoveryContext } from '../src/network/context.ts';
const require = createRequire(import.meta.url), { transformSync } = require('@babel/core');
plugin({ name: 'bili-preview-detail', setup(builder) {
  builder.onLoad({ filter: /\/ui\/(?:bili\/index|MediaReaderDetail)\.tsx$/ }, async args => ({ contents: transformSync(await Bun.file(args.path).text(), {
    filename: args.path, babelrc: false, configFile: false, presets: [[require('babel-preset-solid'), { generate: 'universal', moduleName: '@pocketjs/framework/renderer' }], [require('@babel/preset-typescript'), { isTSX: true, allExtensions: true }]],
  }).code, loader: 'js' }));
} });
type Node = { props: any };
const element = (props: any): Node => ({ props });
mock.module('@pocketjs/framework/renderer', () => ({ createComponent, mergeProps, memo: createMemo, effect: createRenderEffect }));
mock.module('@pocketjs/framework/components', () => ({ FocusScope: element, View: element, Text: element, Image: element }));
let descriptionMeasures=0;
const hostExports = { ...await import('@pocketjs/framework/host') };
mock.module('@pocketjs/framework/host', () => ({ ...hostExports, getOps: () => ({ measureText: (text: string) => { if (text.includes('界')) descriptionMeasures++; return text.length * 7; } }) }));
const realWatch = await import('@podjs/framework/watch');
mock.module('@podjs/framework/watch', () => ({ ...realWatch, getDisplayMetrics: () => ({ shape: 'round', logicalWidth: 233, logicalHeight: 233, physicalWidth: 466, physicalHeight: 466 }), kv: { get: () => undefined, set() {} } }));
let firePreload:(()=>void)|undefined;
mock.module('@podjs/framework/services', () => ({ delay: (ms:number) => ({
 result: ms===750 ? new Promise<void>(resolve=>{firePreload=resolve;}) : Promise.resolve(),
 cancel() {if(ms===750)firePreload=undefined;}
}), hostOperation: () => ({ result: Promise.resolve(), cancel() {} }) }));
mock.module('../src/ui/ScrollEntries.tsx', () => ({ ScrollEntries: (props: any) => element({ get children() { return props.entries.map((entry: any) => entry.render()); } }) }));
let rss: any;
mock.module('../src/ui/ReaderBody.tsx', () => ({ReaderBody:(props:any)=>element({
  get children(){return props.footer?.map((row:any)=>row.render());},
})}));
mock.module('../src/ui/reader-fonts.ts', () => ({useReaderFonts:()=>()=>undefined}));
mock.module('../src/ui/ReaderTitleEntry.tsx', () => ({useReaderTitleEntry:()=>()=>({height:28,render:()=>null})}));
const {MediaReaderDetail}=await import('../src/ui/MediaReaderDetail.tsx');
mock.module('../src/ui/MediaReaderDetail.tsx', () => ({ MediaReaderDetail: (props: any) => {
  rss = props;
  return createComponent(MediaReaderDetail,props);
} }));
mock.module('../src/ui/ReaderBackground.tsx', () => ({ ReaderBackground: () => null, useReaderBackgrounds: () => () => undefined }));
for (const [path, name] of [
  ['bili/CommentScreen', 'CommentScreen'], ['bili/BiliSideMenu', 'BiliSideMenu'], ['RemoteImage', 'RemoteImage'], ['SwipeCard', 'SwipeCard'],
  ['SafeQrScreen', 'SafeQrScreen'], ['AutoScrollSettingsScreen', 'WatchSwitch'], ['DeleteConfirmDialog', 'DeleteConfirmDialog'],
  ['DownloadPhoneAppDialog', 'DownloadPhoneAppDialog'], ['WatchProgressIndicator', 'WatchProgressIndicator'], ['ShareQrScreen', 'ShareQrScreen'],
]) mock.module(`../src/ui/${path}.tsx`, () => ({ [name!]: () => null }));
const { BiliScreen } = await import('../src/ui/bili/index.tsx');
const stops: (() => void)[] = [];
afterEach(() => { stops.splice(0).forEach(stop => stop()); });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function nodes(root: any): Node[] {
  if (typeof root === 'function') return nodes(root()); if (Array.isArray(root)) return root.flatMap(nodes);
  if (!root || typeof root !== 'object' || !root.props) return [];
  return [root, ...nodes(root.props.children)];
}
test('both native-mode and RSS-mode offline detail play buttons delegate resolution to the playback controller', async () => {
  for (const originalContentEnabled of [true, false]) {
    const navigated: any[] = [], errors: string[] = []; let resolutions = 0;
    const root = createRoot(stop => { stops.push(stop); return BiliScreen({
      width: 233, height: 233, route: { name: 'detail', aid: 7, bvid: 'BVfixture', cid: 19 },
      settings: { originalContentEnabled },
      client: { detail: async () => { throw Error('offline'); }, resolvePlayback: async () => { resolutions++; throw Error('should_resolve_in_controller'); } } as never,
      loadLocalDetail: async () => ({ item: { aid: 7, bvid: 'BVfixture', cid: 19, title: 'saved fixture' }, pages: [] }),
      onNavigate: route => navigated.push(route), onBack() {}, onError: value => errors.push(value),
    }); });
    await flush();
    if (originalContentEnabled) nodes(root).find(node => node.props.accessibilityLabel === '播放')!.props.onPress();
    else rss.onPlay();
    await flush();
    expect(navigated).toEqual([{ name: 'player', cid: 19, aid: 7, bvid: 'BVfixture', title: 'saved fixture' }]);
    expect(resolutions).toBe(0); expect(errors).toEqual([]);
    stops.pop()!();
  }
});


test('RSS-style Bili detail presents a retry after the first read fails', async () => {
  let reads=0;
  const root=createRoot(stop=>{
    stops.push(stop);
    return BiliScreen({
      width:233,height:233,route:{name:'detail',aid:7,cid:19},settings:{originalContentEnabled:false},
      client:{detail:async()=>{
        if(++reads===1)throw Object.assign(Error('fixture offline'),{code:'network_error'});
        return {item:{aid:7,cid:19,title:'recovered fixture'},pages:[]};
      },getSession:async()=>null} as never,
      onNavigate(){},onBack(){},
    });
  });
  await flush();
  expect(nodes(root).some(node=>String(node.props.children).includes('fixture offline'))).toBe(true);
  const retry=nodes(root).find(node=>node.props.accessibilityLabel==='重试');
  expect(retry?.props.onPress).toBeFunction();
  retry!.props.onPress();
  await flush();
  expect(reads).toBe(2);
  expect(rss.title).toBe('recovered fixture');
});

test('cached Bili RSS-style detail offers a page retry without blocking cached content',async()=>{
  let reads=0,checks=0,finishRead!:()=>void;
  const scope=new NetworkRecovery({
    observe:report=>{report('unavailable');return()=>{};},
    check:async()=>{checks++;return 'unavailable';},
  });
  scope.setActive(true);
  const cached={item:{aid:7,cid:19,title:'saved fixture'},pages:[]};
  const root=createRoot(stop=>{
    stops.push(()=>{stop();scope.dispose();});
    return createComponent(NetworkRecoveryContext.Provider,{value:scope,get children(){
      return createComponent(BiliScreen,{
        width:233,height:233,route:{name:'detail',aid:7,cid:19},settings:{originalContentEnabled:false},
        client:{getSession:async()=>null,detail:async()=>{
          if(++reads===1)throw Object.assign(Error('fixture offline'),{code:'network_error'});
          await new Promise<void>(resolve=>{finishRead=resolve;});
          return {...cached,item:{...cached.item,title:'updated fixture'}};
        }} as never,
        loadLocalDetail:async()=>cached,onNavigate(){},onBack(){},
      });
    }});
  });
  const label=(text:string)=>nodes(root).find(node=>node.props.accessibilityLabel===text);
  await flush();
  expect({title:rss.title,message:rss.message,blocking:scope.blocking,checks,reads}).toEqual({
    title:'saved fixture',message:'Error: fixture offline',blocking:false,checks:0,reads:1,
  });
  expect(label('收藏')).toBeDefined();
  expect(label('分享')).toBeDefined();
  const retry=label('重试');
  expect(retry?.props.onPress).toBeFunction();
  retry!.props.onPress();
  retry!.props.onPress();
  await flush();
  expect(reads).toBe(2);
  expect(rss.title).toBe('saved fixture');
  expect(label('重试')).toBeUndefined();
  finishRead();await flush();
  expect({title:rss.title,message:rss.message,blocking:scope.blocking,checks}).toEqual({
    title:'updated fixture',message:'',blocking:false,checks:0,
  });
});

test('collapsed detail measures its visible description once across part selection and loading updates',async()=>{
  const desc='界'.repeat(2000);
  descriptionMeasures=0;
  let release!:()=>void;
  const detail={item:{aid:7,cid:19,title:'fixture'},desc,pages:[{cid:19,page:1,part:'Part one'},{cid:20,page:2,part:'Part two'}]};
  const root=createRoot(stop=>{stops.push(stop);return BiliScreen({
    width:233,height:233,route:{name:'detail',aid:7},settings:{originalContentEnabled:true},
    client:{detail:async()=>detail,getSession:()=>new Promise<null>(done=>{release=()=>done(null);})} as never,
    onNavigate(){},onBack(){},
  });});
  await flush();
  const find=(label:string)=>nodes(root).find(node=>node.props.accessibilityLabel===label)!;
  expect(find(desc).props.onPress).toBeFunction();
  const collapsed=descriptionMeasures;
  expect(collapsed).toBeGreaterThan(0);
  expect(collapsed).toBeLessThan(400);
  release();await flush();
  find('Part two').props.onPress();
  expect(descriptionMeasures).toBe(collapsed);
  find(desc).props.onPress();
  expect(descriptionMeasures).toBeGreaterThan(collapsed+1000);
  const expanded=nodes(find(desc)).map(node=>node.props.children).filter(s=>typeof s==='string').join('');
  expect(expanded).toBe(desc);
  find(desc).props.onPress();
  expect(nodes(find(desc)).some(node=>node.props.children==='▼')).toBe(true);
});

test('online quick play passes the scheduled part to the controller outside the route payload in both layouts',async()=>{
 for(const originalContentEnabled of [true,false]){
  let calls=0;
  const playUrl={acceptQuality:[],acceptDescription:[],durl:[{url:'https://fixture.invalid/video',backupUrl:[]}]};
  const root=createRoot(stop=>{
   stops.push(stop);
   return BiliScreen({
    width:233,height:233,route:{name:'detail',aid:7,cid:19},settings:{originalContentEnabled},
    client:{getSession:async()=>null,detail:async()=>({item:{aid:7,cid:19,title:'fixture'},pages:[{cid:19,page:1,part:'first'}]}),
     resolvePlayback:async()=>{calls++;return playUrl;}} as never,
    onNavigate:(route,observe)=>{
     expect(route).toMatchObject({name:'player',aid:7,cid:19});
     expect(route).not.toHaveProperty('observe');
     calls++;observe?.({aid:7,cid:19},Promise.resolve(playUrl));
    },onBack(){},
   });
  });
  await flush();
  expect(firePreload).toBeDefined();
  if(originalContentEnabled)nodes(root).find(node=>node.props.accessibilityLabel==='播放')!.props.onPress();
  else rss.onPlay();
  await flush();
  expect(calls).toBe(1);
  firePreload!();await flush();
  expect(calls).toBe(1);
  stops.pop()!();firePreload=undefined;
 }
});
