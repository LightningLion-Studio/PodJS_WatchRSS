import {expect,test} from "bun:test";
import {parseContent,parseContentAsync,extractReadableHtml,contentText} from "../../src/reader/content.ts";
test("native block order and styles survive mixed HTML",()=>{
 const result=parseContent('<h1>Title</h1><p>Hello <b>world</b><img src="a>b.png" width="20" style="height: 10.5px" alt="A &amp; B">after</p><ol><li>First<li>Second</ol><blockquote><ul><li>Quoted</li></ul></blockquote><pre>code</pre><video poster="p"><source src="movie.mp4"></video>');
 expect(result).toEqual([{type:"text",style:"title",text:"Title"},{type:"text",style:"body",text:"Hello world"},{type:"image",url:"a>b.png",alt:"A & B",width:20,height:11},{type:"text",style:"body",text:"after\n1. First\n2. Second"},{type:"text",style:"quote",text:"- Quoted"},{type:"text",style:"code",text:"code"},{type:"video",url:"movie.mp4",poster:"p"}]);
});
test("preferred article root excludes surrounding and hidden content",()=>{
 const blocks=parseContent('<div>outside</div><article>fallback</article><div class="entry-content"><header>header</header><p>body</p><div aria-hidden="true">hidden</div><aside>ad</aside><script>if(a<b) bad()</script><p>end</p></div>');
 expect(contentText(blocks)).toBe("body\nend");
});
test("plain text is not entity-decoded, bounded blocks retain Unicode",()=>{
 const value="😀".repeat(2500);const blocks=parseContent(value+"\n&copy; literal");
 expect(blocks.every(b=>b.type==="text"&&b.text.length<=4000)).toBe(true);
 expect(contentText(blocks).replaceAll("\n","")).toBe(value+"&copy; literal");
});
test("deep nesting and media-only roots remain parseable",()=>{
 expect(contentText(parseContent("<div>".repeat(5000)+"body"+"</div>".repeat(5000)))).toBe("body");
 expect(parseContent('<p>outside</p><article><img src="image"></article>')).toEqual([{type:"image",url:"image",alt:undefined,width:undefined,height:undefined}]);
});

test("Jsoup text semantics retain pre indentation and separate blockquote paragraphs",()=>{
 expect(parseContent('<pre>a\n  b</pre>')).toEqual([{type:"text",style:"code",text:"a\n  b"}]);
 expect(parseContent('<blockquote><p>first</p><p>second</p></blockquote>')).toEqual([{type:"text",style:"quote",text:"first second"}]);
});

import nativeFixtures from "./native-content-fixtures.json";
test("matches captured production Kotlin parser fixtures",()=>{
 const normalize=(value:unknown):unknown=>JSON.parse(JSON.stringify(value,(_key,v)=>v===null?undefined:v));
 for(const fixture of nativeFixtures)expect(normalize(parseContent(fixture.raw))).toEqual(normalize(fixture.blocks));
});

test('async production default keeps legacy blocks and rejects pre-cancelled input',async()=>{
 expect(await parseContentAsync('<p>one<img src="a">two</p>')).toEqual(parseContent('<p>one<img src="a">two</p>'));
 const abort=new AbortController();abort.abort();
 await expect(parseContentAsync('plain text',abort.signal)).rejects.toThrow('HTML parse cancelled');
});

test('readable candidate scoring preserves ties, inline boundaries and pre whitespace',()=>{
 const pick=(html:string)=>extractReadableHtml(html,'https://example.org/');
 const nested='<article id="first">'+'<main>'.repeat(1200)+'a<span> b</span>'+'</main>'.repeat(1200)+'</article>';
 expect(pick(nested+'<article>c d</article>')?.startsWith('<article id="first">')).toBe(true);
 expect(pick('<main>aaaaa</main><pre role="main">  a<br>  b  </pre>')).toBe('<main>aaaaa</main>');
 expect(pick('<main>aaaa</main><pre role="main">  a<br>  b  </pre>')?.startsWith('<pre')).toBe(true);
});

test('article class priority keeps the first node for each class, even when empty',()=>{
 const html='<article>fallback</article><div class="entry-content">lower</div>'+
  '<div class="other article-body"><aside>excluded</aside></div><div class="article-body">later</div>';
 expect(contentText(parseContent(html))).toBe('lower');
 expect(contentText(parseContent(html+'<section class="x\tarticle__main__content  y">highest</section>'))).toBe('highest');
 expect(contentText(parseContent('<article>outside</article><main><div><article>first inside</article></div></main>'))).toBe('first inside');
 expect(contentText(parseContent('<article>outside</article><main></main><main><article>second main</article></main>'))).toBe('outside');
 expect(contentText(parseContent('<article>outside</article><main><article> \t<br/></article><article>later</article></main>'))).toBe('outside');
 expect(parseContent(html+'<div class="article__main__content"><video src="only.mp4"></video></div>')).toEqual([{type:'video',url:'only.mp4',poster:undefined}]);
});

test('compaction retains trims, style boundaries, raw line breaks and exact surrogate splits',()=>{
 const a='甲'.repeat(1023),b='文'.repeat(1024);
 const html='<p> '+a+'😀 </p><p> 乙 </p><pre>'+b+'</pre><p>丙</p>';
 expect(parseContent(html)).toEqual([
  {type:'text',style:'body',text:a},{type:'text',style:'body',text:'😀\n乙'},
  {type:'text',style:'code',text:b},{type:'text',style:'body',text:'丙'},
 ]);
 expect(parseContent(' 前 \r\n \t 后 \r \n'+a+'😀')).toEqual([
  {type:'text',style:'body',text:'前\n后'},{type:'text',style:'body',text:a},{type:'text',style:'body',text:'😀'},
 ]);
});
