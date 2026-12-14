import { describe, expect, test } from "bun:test";
import { BiliError, createBiliClient, type BiliHttpRequest, type BiliHttpResponse, type BiliSecureStore, type BiliTransport } from "../../src/bili/index.ts";
import { md5, text, utf8 } from "../../src/bili/portable.ts";

const bytes=(value:unknown)=>new TextEncoder().encode(JSON.stringify(value));
class Store implements BiliSecureStore { values=new Map<string,string>(); get value(){return this.values.get("watchrss.bili.session.v1")??null} set value(v:string|null){if(v===null)this.values.delete("watchrss.bili.session.v1");else this.values.set("watchrss.bili.session.v1",v)} async get(k:string){return this.values.get(k)??null} async set(k:string,v:string){this.values.set(k,v)} async delete(k:string){this.values.delete(k)} }
class Queue implements BiliTransport { requests:BiliHttpRequest[]=[]; constructor(private responses:BiliHttpResponse[]){} async request(r:BiliHttpRequest){this.requests.push(r);const value=this.responses.shift();if(!value)throw new Error("unexpected request");return value} }
const response=(data:unknown,headers:Record<string,string|string[]>={}):BiliHttpResponse=>({status:200,headers,body:bytes({code:0,message:"ok",data})});

describe("bilibili shared client",()=>{
 test("portable MD5 is RFC compatible",()=>expect(md5("abc")).toBe("900150983cd24fb0d6963f7d28e17f72"));
 test("portable MD5 matches Bun for Unicode WBI values",()=>{for(const value of ["搜索🎬","𠮷野家","emoji-😀-中文"]){const expected=new Bun.CryptoHasher("md5").update(value).digest("hex");expect(md5(value)).toBe(expected)}});
 test("portable UTF-8 decodes four-byte characters in live-sized JSON",()=>{const json=JSON.stringify({title:"匿名搜索 🎬 𠮷",padding:"x".repeat(8192)});expect(JSON.parse(text(utf8(json)))).toEqual(JSON.parse(json))});
 test("QR success persists cookies then refreshes WBI identity",async()=>{const store=new Store(),transport=new Queue([
   response({code:0,message:"",refresh_token:"sanitized-refresh"},{"Set-Cookie":["SESSDATA=sanitized; Path=/; HttpOnly","bili_jct=sanitized-csrf; Path=/","DedeUserID=42; Path=/"]}),
   response({wbi_img:{img_url:"https://i.example/abcdefghijklmnopqrstuvwxyz012345.png",sub_url:"https://i.example/ABCDEFGHIJKLMNOPQRSTUVWXYZ987654.png"}})
 ]);const client=createBiliClient({transport,secureStore:store,now:()=>1000});expect(await client.pollQrLogin("safe-key")).toEqual({status:"success",code:0,message:""});const session=await client.getSession();expect(session?.cookies.bili_jct).toBe("sanitized-csrf");expect(session?.refreshToken).toBe("sanitized-refresh");expect(store.values.get("watchrss.bili.session.v1.wbi")).toContain("imgKey");expect(transport.requests[0].headers.Cookie).toBeUndefined()});
 test("anonymous nav keys sign public search without creating a login session",async()=>{const store=new Store(),transport=new Queue([
   {status:200,headers:{},body:bytes({code:-101,message:"账号未登录",data:{wbi_img:{img_url:"https://i.example/abcdefghijklmnopqrstuvwxyz012345.png",sub_url:"https://i.example/ABCDEFGHIJKLMNOPQRSTUVWXYZ987654.png"}}})},
   response({numResults:0,numPages:0,page:1,pagesize:20,result:[]})
 ]);const client=createBiliClient({transport,secureStore:store,now:()=>1000});expect(await client.getLoginState()).toEqual({status:"anonymous"});expect((await client.search("fixture")).results).toEqual([]);expect(await client.getSession()).toBeNull();expect(await client.getLoginState()).toEqual({status:"anonymous"});expect(store.value).toBeNull();expect(store.values.get("watchrss.bili.session.v1.wbi")).toContain("imgKey");expect(transport.requests[1].url).toContain("w_rid=")});
 test("poll loop cleans up promptly on cancellation",async()=>{const listeners=new Set<()=>void>();const signal={aborted:false,addEventListener:(_t:"abort",fn:()=>void)=>listeners.add(fn),removeEventListener:(_t:"abort",fn:()=>void)=>listeners.delete(fn)};const transport=new Queue([response({code:86101,message:"not scanned"})]);const client=createBiliClient({transport,sleep:()=>new Promise(()=>{})});const pending=client.waitForQrLogin("safe-key",{signal});while(!listeners.size)await Promise.resolve();signal.aborted=true;for(const fn of listeners)fn();await expect(pending).rejects.toMatchObject({kind:"cancelled"});expect(listeners.size).toBe(0)});
 test("detail and comments preserve the Android contract",async()=>{const transport=new Queue([response({aid:7,bvid:"BVsafe",cid:8,title:"Fixture",pic:"https://i.example/c.jpg",owner:{mid:2,name:"UP"},pages:[{cid:8,page:1,part:"P1",duration:9}]}),response({cursor:{next:2,is_end:false},replies:[{rpid:3,member:{mid:"2",uname:"A"},content:{message:"hello"}}]})]);const client=createBiliClient({transport});const detail=await client.detail({bvid:"BVsafe"});expect(detail.item.title).toBe("Fixture");expect(detail.pages[0].cid).toBe(8);const page=await client.comments({oid:7});expect(page.replies[0].content?.message).toBe("hello")});
 test("mutations require csrf and only post when explicitly invoked",async()=>{const transport=new Queue([]),client=createBiliClient({transport});await expect(client.like({aid:1,liked:true})).rejects.toBeInstanceOf(BiliError);expect(transport.requests).toHaveLength(0)});
 test("favorite uses csrf form and video referer",async()=>{const store=new Store();store.value=JSON.stringify({cookies:{bili_jct:"safe",SESSDATA:"safe-session"},updatedAt:1});const transport=new Queue([response({prompt:true})]);const client=createBiliClient({transport,secureStore:store});expect(await client.favorite({aid:7,bvid:"BVsafe",addMediaIds:[9]})).toEqual({prompt:true});const request=transport.requests[0];expect(request.method).toBe("POST");expect(request.headers.Referer).toContain("/video/BVsafe");expect(new TextDecoder().decode(request.body)).toContain("csrf=safe")});
 test("history and watch-later reads retain cursor and item identities",async()=>{const transport=new Queue([response({cursor:{max:88,view_at:99,business:"archive",ps:20},list:[{title:"Viewed",progress:12,history:{oid:7,bvid:"BVsafe",cid:8,business:"archive"}}]}),response({count:1,list:[{aid:7,bvid:"BVsafe",title:"Later"}]})]);const client=createBiliClient({transport});const history=await client.history();expect(history.cursor?.viewAt).toBe(99);expect(history.items[0].history?.cid).toBe(8);const later=await client.toView();expect(later.items[0].bvid).toBe("BVsafe")});
 test("MP4 playback requests native parameters and retries a voucher-only WBI response",async()=>{const store=new Store();store.values.set("watchrss.bili.session.v1.wbi",JSON.stringify({imgKey:"7cd084941338484aae1ad9425b84077c",subKey:"4932caff0ff746eab6f01bf08b70ac45"}));const transport=new Queue([response({v_voucher:"voucher"}),response({quality:32,durl:[{order:1,url:"https://example.com/first.mp4"},{order:2,url:"https://example.com/second.mp4"}]})]);const client=createBiliClient({transport,secureStore:store,now:()=>1000});const source=await client.resolvePlayback({cid:8,bvid:"BVsafe",preferMp4:true});expect(source.durl).toHaveLength(2);expect(transport.requests.map(request=>new URL(request.url).pathname)).toEqual(["/x/player/wbi/playurl","/x/player/playurl"]);for(const request of transport.requests){const query=new URL(request.url).searchParams;expect(query.get("qn")).toBe("32");expect(query.get("fnval")).toBe("1");expect(query.get("platform")).toBe("html5")}expect(new URL(transport.requests[0].url).searchParams.has("w_rid")).toBe(true);expect(new URL(transport.requests[1].url).searchParams.has("w_rid")).toBe(false)});
 test("MP4 playback uses the legacy endpoint when WBI keys are unavailable",async()=>{const transport=new Queue([{status:200,headers:{},body:bytes({code:-101,message:"anonymous",data:{}})},response({quality:32,durl:[{url:"https://example.com/legacy.mp4"}]})]);const client=createBiliClient({transport});const source=await client.resolvePlayback({cid:8,bvid:"BVsafe",preferMp4:true});expect(source.durl[0]?.url).toBe("https://example.com/legacy.mp4");expect(transport.requests.map(request=>new URL(request.url).pathname)).toEqual(["/x/web-interface/nav","/x/player/playurl"])});
 test("MP4 playback does not hide a WBI API error with a legacy retry",async()=>{const store=new Store();store.values.set("watchrss.bili.session.v1.wbi",JSON.stringify({imgKey:"7cd084941338484aae1ad9425b84077c",subKey:"4932caff0ff746eab6f01bf08b70ac45"}));const transport=new Queue([{status:200,headers:{},body:bytes({code:-403,message:"forbidden",data:null})}]);const client=createBiliClient({transport,secureStore:store});await expect(client.resolvePlayback({cid:8,bvid:"BVsafe",preferMp4:true})).rejects.toMatchObject({code:-403});expect(transport.requests).toHaveLength(1)});
 test("coin triple watch-later and report use original explicit form contracts",async()=>{const store=new Store();store.value=JSON.stringify({cookies:{bili_jct:"safe",SESSDATA:"safe-session"},updatedAt:1});const transport=new Queue([response({like:true}),response({like:true,coin:true,fav:true}),response({}),response({})]);const client=createBiliClient({transport,secureStore:store});expect(await client.coin({aid:7,multiply:2,selectLike:true})).toEqual({liked:true});expect(await client.triple({aid:7})).toEqual({like:true,coin:true,favorite:true});await client.addToView({bvid:"BVsafe"});await client.reportHistory({aid:7,cid:8,progressSeconds:-2});const bodies=transport.requests.map(r=>new TextDecoder().decode(r.body));expect(bodies[0]).toContain("multiply=2");expect(bodies[1]).toContain("aid=7");expect(bodies[2]).toContain("bvid=BVsafe");expect(bodies[3]).toContain("progress=0")});
 test("cookie refresh replaces persisted session and confirms the old token",async()=>{const store=new Store();store.value=JSON.stringify({cookies:{bili_jct:"old-csrf",SESSDATA:"old-session",DedeUserID:"42"},refreshToken:"old-refresh",updatedAt:1});let cryptoInput="",pem="";const transport=new Queue([
   response({refresh:true,timestamp:1234}),
   {status:200,headers:{"Content-Type":"text/html"},body:new TextEncoder().encode('<div id="1-name">refresh-csrf</div>')},
   response({refresh_token:"new-refresh"},{"Set-Cookie":["SESSDATA=new-session; Path=/; HttpOnly","bili_jct=new-csrf; Path=/"]}),
   response({}),
   {status:200,headers:{},body:bytes({code:-101,message:"账号未登录",data:{wbi_img:{img_url:"https://i.example/abcdefghijklmnopqrstuvwxyz012345.png",sub_url:"https://i.example/ABCDEFGHIJKLMNOPQRSTUVWXYZ987654.png"}}})}
 ]);const client=createBiliClient({transport,secureStore:store,now:()=>2000,rsaOaepSha256:{async encrypt(key,input){pem=key;cryptoInput=new TextDecoder().decode(input);return new Uint8Array([0,10,255])}}});expect(await client.refreshCookies()).toEqual({refreshed:true,checked:true,forced:false,confirmed:true});expect(cryptoInput).toBe("refresh_1234");expect(pem).toContain("BEGIN PUBLIC KEY");expect(transport.requests[1].url).toEndWith("/correspond/1/000aff");expect(new TextDecoder().decode(transport.requests[2].body)).toContain("refresh_token=old-refresh");expect(new TextDecoder().decode(transport.requests[3].body)).toContain("csrf=new-csrf");const restored=createBiliClient({transport:new Queue([]),secureStore:store});expect(await restored.getLoginState()).toEqual({status:"authenticated",userId:"42"});expect((await restored.getSession())?.refreshToken).toBe("new-refresh");expect((await restored.getSession())?.cookies.SESSDATA).toBe("new-session")});
 test("cookie refresh check persists timestamp and skips crypto when current",async()=>{const store=new Store();store.value=JSON.stringify({cookies:{bili_jct:"csrf",SESSDATA:"session"},refreshToken:"refresh",updatedAt:1});const transport=new Queue([response({refresh:false,timestamp:4321})]);const client=createBiliClient({transport,secureStore:store,now:()=>5000});expect(await client.refreshCookies()).toEqual({refreshed:false,checked:true,forced:false});expect((await client.getSession())?.cookieRefreshCheckedAt).toBe(4321);expect(transport.requests).toHaveLength(1)});
});


test('HEVC-only WBI DASH keeps the existing MP4 legacy fallback instead of enabling HEVC',async()=>{
 const store=new Store();store.values.set('watchrss.bili.session.v1.wbi',JSON.stringify({imgKey:'7cd084941338484aae1ad9425b84077c',subKey:'4932caff0ff746eab6f01bf08b70ac45'}));
 const transport=new Queue([response({dash:{video:[{base_url:'https://fixture/hevc',codecid:12}],audio:[]}}),response({durl:[{url:'https://fixture/avc.mp4'}]})]);
 const result=await createBiliClient({transport,secureStore:store}).resolvePlayback({cid:8,bvid:'BVsafe',preferMp4:true});
 expect(result.durl[0]?.url).toBe('https://fixture/avc.mp4');expect(transport.requests).toHaveLength(2);
});

describe("concurrent Bili entry reads",()=>{
 test("route, screen and login state share a cold lookup and retry a rejected read",async()=>{
  const secureStore=new Store();let reads=0;
  secureStore.get=async()=>{if(++reads===1)throw Error("disk failure");return null;};
  const client=createBiliClient({transport:new Queue([]),secureStore});
  const first=await Promise.allSettled([client.getSession(),client.getSession(),client.getLoginState()]);
  expect(first.map(r=>r.status)).toEqual(["rejected","rejected","rejected"]);
  expect(reads).toBe(1);
  expect(await Promise.all([client.getSession(),client.getSession(),client.getLoginState()])).toEqual([null,null,{status:"anonymous"}]);
  expect(reads).toBe(2);
 });
 test("a late read cannot restore a logged out account or overwrite newer state",async()=>{
  const secureStore=new Store();
  const pending:((s:string)=>void)[]=[];
  secureStore.get=()=>new Promise<string>(done=>pending.push(done));
  const client=createBiliClient({transport:new Queue([]),secureStore});
  const old=client.getSession();
  await client.clearSession();
  pending[0]!(JSON.stringify({cookies:{},updatedAt:1}));
  expect(await old).toBeNull();
  expect(await client.getSession()).toBeNull();
  client.invalidateSession();
  const stale=client.getSession();
  client.invalidateSession();
  const current=client.getSession();
  pending[2]!(JSON.stringify({cookies:{},updatedAt:3}));
  expect((await current)?.updatedAt).toBe(3);
  pending[1]!(JSON.stringify({cookies:{},updatedAt:2}));
  expect(await stale).toBeNull();
  expect((await client.getSession())?.updatedAt).toBe(3);
 });
 test("malformed local data can be repaired without recreating the client",async()=>{
  const secureStore=new Store();let reads=0;
  secureStore.get=async()=>++reads===1?"[":JSON.stringify({cookies:{},updatedAt:1});
  const client=createBiliClient({transport:new Queue([]),secureStore});
  await expect(client.getSession()).rejects.toThrow();
  expect((await client.getSession())?.updatedAt).toBe(1);
  expect(reads).toBe(2);
 });
});
