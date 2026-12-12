import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('local MCP regression', async t => {
 const server=createServer((req,res)=>{
  const fixtures={
   '/text':['text/plain','日本語'.repeat(300)],
   '/json':['application/json','{"id":9007199254740993,"data":"'+ 'a'.repeat(800)+'"}'],
   '/md':['text/markdown','# 日本語\n'+ 'a'.repeat(800)],
   '/html':['text/html','<html><title>Test</title><main><h1>日本語</h1><p>'+ 'a'.repeat(800)+'</p></main></html>'],
   '/bad':['application/jsonp','{}'],
   '/error':['text/plain','missing']
  };
  const f=fixtures[req.url];res.writeHead(req.url==='/error'?404:200,{'content-type':f[0]});res.end(f[1]);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const client=new Client({name:'regression',version:'1'});
 try {
  await client.connect(new StdioClientTransport({command:process.execPath,args:['dist/index.js']}));
  async function call(path, name='fetch_page',format='markdown'){
   const r=await client.callTool({name,arguments:{url:'http://127.0.0.1:'+server.address().port+path,...(name==='fetch_page'?{maxChars:500,format}:{})}});
   return [r,JSON.parse(r.content[0].text)];
  }
  for(const [path,key,format] of [['/text','plainText','text'],['/json','json','text'],['/md','markdown','markdown'],['/html','markdown','markdown'],['/html','plainText','text']]){
   await t.test(path+' '+format,async()=>{
    const [r,p]=await call(path,'fetch_page',format);assert.ok(!r.isError);assert.equal(p.textLength,p[key].length);assert.ok(p.textLength<=500);assert.ok(p.truncated);
    if(path==='/json')assert.match(p.json,/9007199254740993/);
    const [m,q]=await call(path,'fetch_page_metadata');assert.ok(!m.isError);assert.ok(!(key in q));
   });
  }
  await t.test('HTTP error',async()=>{const [r,p]=await call('/error');assert.ok(r.isError);assert.equal(p.status,404);});
  await t.test('unsupported MIME',async()=>{const [r]=await call('/bad');assert.ok(r.isError);});
 }finally{await client.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
