import {afterEach,beforeEach,expect,test} from 'bun:test';
import {gzipSync,gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {editorBlocks} from '../src/notes/editor-blocks';
import {prepareNotePreview} from '../src/notes/preview';
const host=globalThis as any;
let old:any;
beforeEach(()=>{old=host.__podByteCodecs;host.__podByteCodecs={gunzipBytes:(bytes:Uint8Array)=>new Uint8Array(gunzipSync(bytes))};});
afterEach(()=>{host.__podByteCodecs=old;});
function row(html:string,extra:object={},version=2){
 const payload={version,kind:'rich',paragraph:{number:3},htmlHash:createHash('sha256').update(html).digest('hex'),...extra};
 const data=gzipSync(JSON.stringify(payload)).toString('base64url');
 return `<div data-watchrss-editor-${version===1?'v1':'block-v2'}="${data}" style="white-space:pre-wrap">${html}</div>`;
}
test("phone HTML becomes editable Markdown and only a body edit converts it",()=>{
 const source=[
  row('<p><span style="font-size: 2.0em;"><b>标题</b></span></p>'),
  row('<p><b>粗体</b> <i>斜体</i> <s>删除</s> <a href="https://example.org" target="_blank">链接</a></p>'),
  row('<br>'),row('<ul><li>无序</li></ul>'),row('<ol><li>有序</li></ol>'),
  row('<p><img src="assets/abc.png" width="80" height="90" alt="合成"></img></p>'),
  row('<p>文字&amp;符号<br>下一行&#10;第三行</p>'),row('<p><code>inline code</code></p>'),'普通行'
 ].join('\n');
 const projection=editorBlocks(source)!;
 expect(projection.text).toBe('# 标题\n**粗体** *斜体* ~~删除~~ [链接](https://example.org)\n\n- 无序\n3. 有序\n![合成](assets/abc.png)\n文字&符号\n下一行\n第三行\n`inline code`\n普通行');
 expect(projection.restore(projection.text)).toBe(source);
 expect(projection.restore(projection.text.replace('粗体','更改'))).toBe(projection.text.replace('粗体','更改'));
 expect(projection.editorOffset(source.indexOf('普通行'))).toBe(projection.text.indexOf('普通行'));
});
test("protected special lines survive mixed edits and previews still recognize Markdown images",()=>{
 const unsupported=row('<p><span style="color:red;">红色</span></p>');
 const changed=row('<p>正文</p>');
 const projection=editorBlocks([unsupported,changed].join('\n'))!;
 expect(projection.text).toContain('只读');
 expect(projection.accepts(projection.text.replace('红色','修改'))).toBe(false);
 const saved=projection.restore(projection.text.replace('正文','![图](assets/test.png)'))!;
 expect(saved).toBe(unsupported+'\n![图](assets/test.png)');
 expect(prepareNotePreview(saved)).toContainEqual({kind:'image',description:'图',path:'assets/test.png'});
});
test("legacy source, hash mismatch and broken blocks",()=>{
 const legacy=editorBlocks(row('回显',{kind:'source',text:'**原文**'},1))!;
 expect(legacy.text).toBe('**原文**');
 expect(legacy.restore('更改')).toBe('更改');
 for(const raw of [row('原文').replace('原文','替换'),row('<table>未知</table>'),row('<p><b>未配对</p>'),row('<p>![字面](assets/a.png)</p>'),row('&lt;img src=&quot;assets/b.png&quot;&gt;'),row('!<a href="assets/c.png">链接</a>')]){
   const view=editorBlocks(raw)!;
   expect(view.text).toContain('只读');expect(view.restore('改坏')).toBeNull();
 }
});
