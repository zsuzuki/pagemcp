import { createServer } from 'node:http';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const roots=process.argv.slice(2).map(x=>resolve(x));
if (!roots.length) throw Error('Usage: node bench.mjs BASE FIXED OPTIMIZED');
const fixtures=new Map();
for(const kb of [10,100,1024]) {
 const paragraph='<p>'+ 'A technical paragraph with Japanese 日本語 and <a href="/ref">a link</a>. '.repeat(12)+'</p>';
 fixtures.set('/html'+kb,['text/html','<html><head><title>Benchmark</title></head><body><main><h1>Benchmark</h1>'+paragraph.repeat(Math.ceil(kb*1024/Buffer.byteLength(paragraph)))+'</main></body></html>']);
}
fixtures.set('/json',['application/json',JSON.stringify(Array.from({length:4000},(_,i)=>({id:i,name:'日本語',value:i/3})))]);
fixtures.set('/text',['text/plain','日本語 technical text\n'.repeat(10000)]);
const server=createServer((req,res)=>{const f=fixtures.get(req.url); if(!f){res.writeHead(404);res.end();return;}res.setHeader('content-type',f[0]);res.end(f[1]);});
server.listen(0,'127.0.0.1');await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const results=[];
function rss(pid){try{return Number(execFileSync('ps',['-o','rss=','-p',String(pid)],{encoding:'utf8'}).trim())/1024;}catch{return null;}}
try {
for(const root of roots){
 const require=createRequire(resolve(root,'package.json'));
 const {Client}=await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')));
 const {StdioClientTransport}=await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/stdio.js')));
 const transport=new StdioClientTransport({command:process.execPath,args:[resolve(root,'dist/index.js')],cwd:root,stderr:'inherit'});
 const client=new Client({name:'benchmark',version:'1.0.0'});
 const start=performance.now();
 try {
 await client.connect(transport);
 const startupMs=performance.now()-start, idleRssMiB=rss(transport.pid);
 async function call(path,tool='fetch_page',format='markdown'){
 const r=await client.callTool({name:tool,arguments:{url:base+path,...(tool==='fetch_page'?{format,maxChars:20000}:{})}},undefined,{timeout:120000});
 assert.ok(!r.isError,JSON.stringify(r)); return Buffer.byteLength(r.content[0].text);
 }
 for(const [path,tool,format,n] of [['/text','fetch_page','text',30],['/json','fetch_page','text',30],['/html10','fetch_page','markdown',30],['/html100','fetch_page','markdown',20],['/html1024','fetch_page','markdown',5],['/html100','fetch_page','text',20],['/html100','fetch_page_metadata','text',30],['/html10','fetch_page','markdown',Number(process.env.SOAK||100)]]){
 const cold=performance.now();await call(path,tool,format);const firstMs=performance.now()-cold;
 const before=rss(transport.pid);const samples=[];let bytes=0, maxSampledRss=before;
 for(let i=0;i<n;i++){const t=performance.now();bytes+=await call(path,tool,format);samples.push(performance.now()-t);if(i%5===0)maxSampledRss=Math.max(maxSampledRss??0,rss(transport.pid)??0);}
 const after=rss(transport.pid);samples.sort((a,b)=>a-b);
 results.push({root,path,tool,format,n,startupMs,idleRssMiB,firstMs,medianMs:samples[Math.floor(n/2)],p95Ms:samples[Math.ceil(n*.95)-1],rssBeforeMiB:before,rssAfterMiB:after,maxSampledRssMiB:Math.max(maxSampledRss??0,after??0),meanResponseBytes:bytes/n});
 }
 }finally{await client.close();}
}
console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,results},null,2));
}finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
