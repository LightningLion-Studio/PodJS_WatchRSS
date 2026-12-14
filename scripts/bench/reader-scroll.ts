import {frameworkRoot} from '../framework-path';
/** Build a standalone, instrumented copy; production sources are not patched.
 * bun scripts/bench/reader-scroll.ts --framework=... --out=.../baseline.js
 * bun baseline.js --html=... --timing=... --out=.../baseline.json
 * --runtime=quickjs --layout-slices-profile=1 records slice/publish milliseconds
 * in reader-memory probe metadata using the original wall clock, not timeline time.
 */
import {createRequire} from "node:module";
import {resolve, dirname} from "node:path";
import {realpathSync} from "node:fs";
const arg=(name:string,fallback:string)=>process.argv.find(v=>v.startsWith(`--${name}=`))?.slice(name.length+3)??fallback;
const framework=resolve(arg("framework",frameworkRoot));
const pocket=resolve(framework,"vendor/pocketjs");
const require=createRequire(resolve(pocket,"package.json"));
const {transformSync}=require("@babel/core"),t=require("@babel/types");
const profile=(name:string,body:any)=>t.callExpression(t.memberExpression(t.memberExpression(t.identifier("globalThis"),t.identifier("__readerProfile")),t.identifier("time")),[t.stringLiteral(name),t.arrowFunctionExpression([],body)]);
const count=(name:string)=>t.expressionStatement(t.callExpression(t.memberExpression(t.memberExpression(t.identifier("globalThis"),t.identifier("__readerProfile")),t.identifier("count")),[t.stringLiteral(name)]));
const instrument=()=>({visitor:{
 FunctionDeclaration(path:any){
  if(["contentLayoutSteps","createLiveWindowRows","createWindowRows"].includes(path.node.id?.name))path.node.body.body.unshift(count(path.node.id.name));
  if(path.node.id?.name==="ReaderTextRow")path.node.body=t.blockStatement([t.returnStatement(profile("readerTextRow",path.node.body))]);
  if(path.node.id?.name==="SystemTextLine")path.node.body=t.blockStatement([t.returnStatement(profile("systemTextLine",path.node.body))]);
 },
 VariableDeclarator(path:any){
  if(path.node.id?.name==="visible"&&path.node.init?.type==="CallExpression"){
   const fn=path.node.init.arguments[0];if(fn?.type==="ArrowFunctionExpression")fn.body=profile("visible",fn.body);
  }
  if(path.node.id?.name==="setter"&&path.getFunctionParent()?.node.id?.name==="createSignal"){
   const fn=path.node.init;if(fn?.body?.type==="BlockStatement")fn.body.body.unshift(count("signalWrites"));
  }
 },
 ReturnStatement(path:any){
  if(path.getFunctionParent()?.node.id?.name!=="mapArray"||path.node.argument?.type!=="ArrowFunctionExpression")return;
  const fn=path.node.argument;fn.body=profile("forDiff",fn.body);
 },
 CallExpression(path:any){
  if(path.node.callee?.type==="MemberExpression"&&path.node.callee.property?.name==="replace"&&path.node.callee.object?.type==="MemberExpression"&&path.node.callee.object.object?.name==="props"&&path.node.callee.object.property?.name==="text"){
   const original=t.cloneNode(path.node);path.replaceWith(profile("progressTextNormalize",original));path.skip();return;
  }
  if(path.node.callee?.type==="MemberExpression"&&path.node.callee.property?.name==="render"&&path.node.callee.object?.name==="row"){
   const original=t.cloneNode(path.node);path.replaceWith(profile("rowMount",original));path.skip();
  }
  if(path.node.callee?.name==="onCleanup"&&path.node.arguments[0]?.type==="ArrowFunctionExpression"){
   const fn=path.node.arguments[0];fn.body=profile("cleanup",fn.body);path.skip();
  }
 },
}});
const aliases:Record<string,string>={
 "solid-js":resolve(pocket,"node_modules/solid-js/dist/solid.js"),
 "solid-js/universal":resolve(pocket,"node_modules/solid-js/universal/dist/universal.js"),
 "@pocketjs/framework":resolve(pocket,"framework/src/index.ts"),
 "@podjs/framework":resolve(framework,"packages/framework/src/index.ts"),
};
const pkg=await Bun.file(resolve(pocket,"package.json")).json();
for(const [key,value] of Object.entries(pkg.exports) as [string,any][]){
 if(!key.startsWith("./"))continue;
 const file=typeof value==="string"?value:value.import??value.default;
 if(typeof file==="string")aliases[`@pocketjs/framework/${key.slice(2)}`]=resolve(pocket,file);
}
const frameworkPackage=await Bun.file(resolve(framework,"packages/framework/package.json")).json();
for(const [key,value] of Object.entries(frameworkPackage.exports) as [string,any][]){
 const file=typeof value==="string"?value:value.import??value.default;
 if(typeof file==="string")aliases["@podjs/framework"+(key==="."?"":key.slice(1))]=resolve(framework,"packages/framework",file);
}
const {solidConditionalProps}=await import(resolve(pocket,"framework/compiler/solid-props.ts"));
const classLiterals=new Set<string>();
const native=arg("runtime","bun")==="quickjs";
const output=resolve(arg("out",native?"/tmp/reader-memory.js":"/tmp/reader-scroll.js"));
const sourceRef=arg("source-ref","");
const retainRows=arg("retain-rows","");
const appRoot=resolve(import.meta.dir,"../..");
const built=await Bun.build({entrypoints:[resolve(import.meta.dir,native?"reader-memory-runner.tsx":"reader-scroll-runner.ts")],outdir:dirname(output),naming:output.split("/").at(-1),target:native?"browser":"bun",format:native?"iife":"esm",conditions:["browser"],alias:aliases,minify:false,plugins:[{name:"reader-scroll-production-solid",setup(builder){
 builder.onResolve({filter:/.*/},args=>{
   if(aliases[args.path])return {path:realpathSync(aliases[args.path])};
   if(sourceRef&&args.path==="./windowed-rows.ts"&&args.importer===resolve(appRoot,"src/ui/ScrollEntries.tsx"))return {path:resolve(appRoot,"src/ui/windowed-rows.ts")};
  });
 builder.onLoad({filter:/\.(tsx|ts|js)$/},async args=>{
  if(!args.path.includes("/src/")&&!args.path.endsWith("/solid.js")&&!(native&&args.path===resolve(import.meta.dir,"reader-memory-runner.tsx")))return;
  let source:string;
  if(sourceRef&&["src/ui/ScrollEntries.tsx","src/ui/ReaderBody.tsx","src/ui/windowed-rows.ts","src/reader/content-layout.ts","src/reader/content.ts"].some(name=>args.path===resolve(appRoot,name))){
   const original=Bun.spawnSync(["git","show",`${sourceRef}:${args.path.slice(appRoot.length+1)}`],{cwd:appRoot});
   if(original.exitCode!==0)throw new Error(original.stderr.toString());source=original.stdout.toString();
  }else source=await Bun.file(args.path).text();
  if(native&&arg("layout-slices-profile","0")==="1"){
   if(args.path===resolve(framework,"packages/framework/src/text-layout.ts"))source=source.replace("clock=options.clock??Date.now","clock=options.clock??globalThis.__readerWallClock").replace("options.onSlice?.(elapsed,count);","options.onSlice?.(elapsed,count); globalThis.__layoutSlices.turns++; globalThis.__layoutSlices.maxMs=Math.max(globalThis.__layoutSlices.maxMs,elapsed); globalThis.__layoutSlices.rows+=count;globalThis.pod.emit(JSON.stringify({...globalThis.__readerMeta,layoutSlices:globalThis.__layoutSlices}));");
   if(args.path===resolve(appRoot,"src/ui/ReaderBody.tsx"))source=source.replace("publish:setPrepared","publish:value=>{const start=globalThis.__readerWallClock();setPrepared(value);globalThis.__layoutSlices.publishes++;globalThis.__layoutSlices.publishMs=Math.max(globalThis.__layoutSlices.publishMs,globalThis.__readerWallClock()-start);globalThis.pod.emit(JSON.stringify({...globalThis.__readerMeta,layoutSlices:globalThis.__layoutSlices}));}");
   if(sourceRef&&args.path===resolve(appRoot,"src/ui/ReaderBody.tsx"))source=source.replace("args=>textLayout.layout(args),setNativeLayouts,error", "args=>textLayout.layout(args),value=>{const start=globalThis.__readerWallClock();setNativeLayouts(value);globalThis.__layoutSlices.publishes++;globalThis.__layoutSlices.publishMs=Math.max(globalThis.__layoutSlices.publishMs,globalThis.__readerWallClock()-start);globalThis.pod.emit(JSON.stringify({...globalThis.__readerMeta,layoutSlices:globalThis.__layoutSlices}));},error");
   if(args.path===resolve(import.meta.dir,"reader-memory-runner.tsx"))source=source.replace("JSON.stringify({t:'bench.meta',blocks:","JSON.stringify(globalThis.__readerMeta={t:'bench.meta',blocks:");
  }
  if(retainRows&&args.path===resolve(appRoot,"src/ui/ReaderBody.tsx")){
   if(!/^\d+$/.test(retainRows))throw new Error("retain-rows must be a nonnegative integer");
   source=source.replace("retainRows={24}",`retainRows={${retainRows}}`);
  }
  if(native&&args.path===resolve(appRoot,"src/ui/ReaderBody.tsx"))source=source.replace("props.ref(handle);","props.ref(handle); globalThis.__readerHandle = handle;");
  if(!native&&args.path===resolve(pocket,"framework/src/frame.ts")){
   // Current PocketJS tracks callback demand in a Map. Preserve needsFrame
   // and unregister the same wrapper on both Map and legacy Set hosts.
   const registration=source.includes("callbacks.set(callback, needsFrame);")
    ?"callbacks.set(callback, needsFrame);":"callbacks.add(callback);";
   if(!source.includes(registration)||!source.includes("callbacks.delete(callback)"))throw Error("Unsupported PocketJS frame registration");
   const wrapper=`const wrapped = (buttons: number) => { globalThis.__readerProfile.count("onFrameCallbacks"); return globalThis.__readerProfile.time("onFrame", () => callback(buttons)); };`;
   source=source.replace(registration,wrapper+registration.replace("(callback","(wrapped")).replace("callbacks.delete(callback)","callbacks.delete(wrapped)");
  }
  const isTs=/\.tsx?$/.test(args.path);
  // Strip types before the profiler moves bodies into wrapper functions.
  // Otherwise copied non-null assertions can escape the TypeScript visitor.
  const stripped=isTs?transformSync(source,{filename:args.path,babelrc:false,configFile:false,presets:[[require("@babel/preset-typescript"),{isTSX:args.path.endsWith(".tsx"),allExtensions:true}]]}).code:source;
  const result=transformSync(stripped,{filename:args.path,babelrc:false,configFile:false,plugins:[...(arg("conditional-memos","0")==="1"?[]:[solidConditionalProps]),...(native?[()=>({visitor:{StringLiteral(path:any){classLiterals.add(path.node.value);}}})]:[instrument])],presets:[...(args.path.endsWith(".tsx")?[[require("babel-preset-solid"),{generate:"universal",moduleName:"@pocketjs/framework/renderer"}]]:[])]});
  return {contents:result.code,loader:"js"};
 });
}}]});
if(!built.success)throw new Error(built.logs.join("\n"));
if(native){
 const {compileClasses}=await import(resolve(pocket,"framework/compiler/tailwind.ts"));
 const styles=compileClasses(classLiterals);
 const source=await Bun.file(output).text();
 await Bun.write(output,`globalThis.__readerWallClock=Date.now;globalThis.__layoutSlices={turns:0,maxMs:0,rows:0,publishes:0,publishMs:0};\nglobalThis.__readerStyles=${JSON.stringify({ids:styles.ids,bin:[...styles.bin]})};\n${source}`);
}
console.log(`Built ${native?"QuickJS ownership":"instrumented Bun"} ReaderBody/PocketJS/Solid/SystemTextLine: ${output}`);
