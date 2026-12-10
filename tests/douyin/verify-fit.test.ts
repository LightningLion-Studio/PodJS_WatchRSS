import {expect,test} from 'bun:test';
import {DOUYIN_AUTH_STATUS_SCRIPT} from '@podjs/framework/services';
import {DOUYIN_LOGIN_QR_EXTRACTION_SCRIPT} from '../../src/media/douyin-login.ts';
import {douyinVerifyFitScript,withDouyinVerifyFit} from '../../src/ui/douyin/verify-fit.ts';

type Reporting='zoomed'|'layout';
/** `fluid` panels are sized by the viewport; the others are pixel-sized and follow the zoom. */
function page(options:{width:number;height:number;vw?:number;vh?:number;reporting?:Reporting;fluid?:boolean;tag?:string}) {
  const vw=options.vw??215,vh=options.vh??180,reporting=options.reporting??'zoomed';
  const attributes=new Map<string,string>(),style:{zoom?:string}={},size={width:options.width,height:options.height};
  const zoom=()=>parseFloat(style.zoom??'')||1;
  /** Size on screen, in page pixels. */
  const shown=()=>{const scale=options.fluid?1:zoom();return {width:size.width*scale,height:size.height*scale};};
  const panel={getBoundingClientRect:()=>{const value=shown(),unit=reporting==='zoomed'?1:zoom();return {width:value.width/unit,height:value.height/unit};}};
  const root={tagName:options.tag??'DIV',style,querySelector:(selector:string)=>selector==='article'?{parentElement:panel}:null,
    getAttribute:(name:string)=>attributes.get(name)??null,setAttribute:(name:string,value:string)=>{attributes.set(name,value);}};
  const document={getElementById:(id:string)=>id==='uc-second-verify'?root:null,querySelectorAll:()=>[],querySelector:()=>null,readyState:'complete'};
  const run=(script:string)=>new Function('document','window',`return ${script}`)(document,{innerWidth:vw,innerHeight:vh});
  return {style,size,shown,run,mode:()=>attributes.get('data-wrss-fit')};
}

for(const reporting of ['zoomed','layout'] as const){
  test(`${reporting} boxes: the panel fits a square page and the zoom is stable`,()=>{
    const p=page({width:400,height:480,reporting}),script=douyinVerifyFitScript(false);
    p.run(script);
    expect(p.mode()).toBe(reporting);
    expect(p.shown().height).toBeCloseTo(180,5);expect(p.shown().width).toBeLessThanOrEqual(215);
    const zoom=p.style.zoom;p.run(script);p.run(script);expect(p.style.zoom).toBe(zoom);
  });
  test(`${reporting} boxes: a round display keeps the corners inside the circle and follows a taller step`,()=>{
    const p=page({width:400,height:480,reporting}),script=douyinVerifyFitScript(true);
    p.run(script);
    expect(Math.hypot(p.shown().width,p.shown().height)).toBeCloseTo(215,5);
    p.size.height=640;p.run(script);p.run(script);
    expect(p.shown().height).toBeCloseTo(180,5);expect(Math.hypot(p.shown().width,p.shown().height)).toBeLessThanOrEqual(215);
  });
}

test('a panel that fits, a non-div root and a viewport-sized panel are left alone',()=>{
  const fits=page({width:150,height:100});fits.run(douyinVerifyFitScript(false));expect(fits.style.zoom).toBeUndefined();
  const other=page({width:400,height:480,tag:'SPAN'});other.run(douyinVerifyFitScript(true));expect(other.style.zoom).toBeUndefined();
  const script=douyinVerifyFitScript(true);
  const restored=page({width:215,height:180,fluid:true,reporting:'layout'});
  for(let i=0;i<5;i++)restored.run(script);
  expect(restored.mode()).toBe('off');expect(restored.style.zoom).toBe('');
  const stable=page({width:215,height:180,fluid:true,reporting:'zoomed'});
  stable.run(script);const zoom=stable.style.zoom;
  for(let i=0;i<5;i++)stable.run(script);
  expect(stable.style.zoom).toBe(zoom);
});

test('the wrapped scripts still evaluate to the status result',()=>{
  const p=page({width:400,height:480});
  expect(p.run(withDouyinVerifyFit(DOUYIN_AUTH_STATUS_SCRIPT,true))).toMatchObject({qr:null,verifying:true});
  expect(p.style.zoom).toBeDefined();
  expect(p.run(withDouyinVerifyFit(DOUYIN_LOGIN_QR_EXTRACTION_SCRIPT,true))).toBeNull();
  const missing={getElementById:()=>null,querySelectorAll:()=>[],querySelector:()=>null,readyState:'complete'};
  expect(new Function('document','window',`return ${withDouyinVerifyFit(DOUYIN_AUTH_STATUS_SCRIPT,false)}`)(missing,{innerWidth:215,innerHeight:180})).toMatchObject({verifying:false});
});
