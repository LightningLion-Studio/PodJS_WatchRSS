/**
 * The login WebView keeps the host's low-memory viewport: no wide viewport and
 * no overview zoom. Douyin's desktop verification panel is therefore laid out
 * larger than the visible page and its buttons are cut off. This runs with every
 * status poll and zooms the panel to fit the page. The page lies inside a round
 * display's circle, whose diameter is at least the page's longer side, so there
 * the panel's diagonal is kept within that side.
 *
 * WebViews differ in whether a zoomed box is measured in zoomed or in layout
 * pixels, so the first zoom is measured again and that answer is kept on the
 * element. A panel sized by the viewport does not follow the zoom: it is
 * restored and left alone.
 */
export function douyinVerifyFitScript(round: boolean): string {
  return `(function(){try{
 var root=document.getElementById('uc-second-verify');
 if(!root||root.tagName.toLowerCase()!=='div')return;
 var mode=root.getAttribute('data-wrss-fit');
 if(mode==='off')return;
 var layout=root.querySelector('article');
 var panel=layout&&layout.parentElement&&layout.parentElement!==root?layout.parentElement:layout;
 if(!panel)return;
 var vw=window.innerWidth,vh=window.innerHeight,zoom=parseFloat(root.style.zoom)||1;
 var box=panel.getBoundingClientRect(),unit=mode==='zoomed'?zoom:1,w=box.width/unit,h=box.height/unit;
 if(!(w>0&&h>0&&vw>0&&vh>0))return;
 var target=Math.max(0.2,Math.min(1,vw/w,vh/h${round ? ",Math.max(vw,vh)/Math.sqrt(w*w+h*h)" : ""}));
 if(target>0.95)target=1;
 if(Math.abs(target-zoom)<0.01)return;
 root.style.zoom=target===1?'':String(target);
 if(mode)return;
 var after=panel.getBoundingClientRect().width,near=function(a,b){return Math.abs(a-b)<=w*0.02;};
 if(near(after,w*target))root.setAttribute('data-wrss-fit','zoomed');
 else if(near(after,w))root.setAttribute('data-wrss-fit','layout');
 else{root.style.zoom='';root.setAttribute('data-wrss-fit','off');}
}catch(_){}})()`;
}

/** Fits the verification panel, then evaluates to the status script's own result. */
export function withDouyinVerifyFit(script: string, round: boolean): string {
  return `${douyinVerifyFitScript(round)},${script}`;
}
