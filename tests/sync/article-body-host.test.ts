import {expect,spyOn,test} from 'bun:test';
import {base64ToBytes,fileChunks,HostServiceError} from '@podjs/framework/services';
import {hostSyncText} from '../../src/sync/article-body-host';

test('article text extraction sends byte-bridge admission failures through the bounded inline append',async()=>{
 const html='<p>'+'a'.repeat(65536)+'</p>';
 const offsets:number[]=[],files:string[]=[];
 let end=0;
 const mocks=[
  spyOn(fileChunks,'createTemp').mockResolvedValue({path:'sync_body/input'}),
  spyOn(fileChunks,'appendBytes').mockImplementation(async(_path,bytes,offset)=>{
   expect(offset).toBe(end);
   if(offset>0)throw new HostServiceError('busy','Byte bridge full');
   end+=bytes.length;
   return {size:end};
  }),
  spyOn(fileChunks,'append').mockImplementation(async(_path,data,offset)=>{
   offsets.push(offset);
   expect(offset).toBe(end);
   end+=base64ToBytes(data).length;
   return {size:end};
  }),
  spyOn(fileChunks,'htmlText').mockImplementation(async()=>{
   expect(end).toBe(html.length);
   return {path:'html_text/output',size:4,sha256:'a'.repeat(64)};
  }),
  spyOn(fileChunks,'openText').mockResolvedValue({id:'text-1'}),
  spyOn(fileChunks,'readTextChunk').mockResolvedValue({text:'text',eof:true,invalidUtf8:false}),
  spyOn(fileChunks,'closeText').mockResolvedValue({closed:true}),
  spyOn(fileChunks,'remove').mockImplementation(async path=>{files.push(path);}),
 ];
 try{
  await expect(hostSyncText.htmlText(html)).resolves.toBe('text');
  expect(offsets).toEqual([65536]);
  expect(files).toEqual(['html_text/output','sync_body/input']);
 }finally{for(const mock of mocks)mock.mockRestore();}
});

test('article text extraction removes a failed temporary input without replaying a write',async()=>{
 const failure=new HostServiceError('host_error','write interrupted');
 const input=spyOn(fileChunks,'createTemp').mockResolvedValue({path:'sync_body/input'});
 const bytes=spyOn(fileChunks,'appendBytes').mockRejectedValue(failure);
 const inline=spyOn(fileChunks,'append').mockImplementation(async()=>{throw Error('unexpected replay');});
 const remove=spyOn(fileChunks,'remove').mockResolvedValue(undefined);
 try{
  await expect(hostSyncText.htmlText('<p>body</p>')).rejects.toBe(failure);
  expect(inline).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith('sync_body/input');
 }finally{for(const mock of [input,bytes,inline,remove])mock.mockRestore();}
});
