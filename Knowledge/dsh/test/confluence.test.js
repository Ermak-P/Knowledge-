import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPageRead, snapshotFromResult, recordPage } from '../confluence.js';

test('only actual Confluence MCP page reads are selected',()=>{
  for (const name of ['mcp__confluence__confluence_get_page','mcp__atlassian__getConfluencePage','mcp__confluence__get_page'])
    assert.equal(isPageRead(name),true,name);
  for (const name of ['mcp__confluence__search','mcp__confluence__update_page','mcp__knowledge__knowledge_confluence','read','mcp__other__get_page'])
    assert.equal(isPageRead(name),false,name);
});

const page={id:'101',title:'Test',version:{number:1},url:'https://docs.example.invalid/wiki/pages/101',
  content:{value:'Exact\r\ntext 🚀',format:'markdown'}};
const result=page=>({isError:false,value:{content:[{type:'text',text:JSON.stringify({page})}]}});
test('native identity and exact content are required; no truncated or fabricated metadata',()=>{
  const snapshot=snapshotFromResult(result(page),'approved-instance');
  assert.equal(snapshot.instance,'approved-instance');
  assert.equal(snapshot.version,1);
  assert.equal(snapshot.content,'Exact\ntext 🚀');
  for (const invalid of [{...page,version:undefined},{...page,truncated:true},{...page,content:undefined},{...page,url:undefined}])
    assert.equal(snapshotFromResult(result(invalid)),undefined);
  assert.equal(snapshotFromResult({...result(page),isError:true}),undefined);
});
test('Confluence Server MCP metadata envelope preserves native revision and Markdown body',()=>{
  const metadata={
    id:'101',title:'Checkout',type:'page',version:52,
    url:'https://docs.example.invalid/pages/viewpage.action?pageId=101',
    space:{key:'TEST',name:'Test space'},
    author:'Fixture',version_date:'2026-12-22T10:01:37.913+03:00',
    attachments:[{id:'102',type:'attachment',title:'example.txt',download_url:'/download/attachments/101/example.txt'}],
    content:{value:'Exact\r\ncheckout rule.',format:'markdown'}
  };
  const envelope={metadata};
  const wrapped=value=>({isError:false,value:{content:[{type:'text',text:JSON.stringify(value)}]}});
  for (const input of [{isError:false,value:envelope},wrapped(envelope),
    {isError:false,value:{structuredContent:envelope}}]) {
    const snapshot=snapshotFromResult(input);
    assert.deepEqual({...snapshot,retrieved_at:undefined},{
      instance:'https://docs.example.invalid',page_id:'101',version:52,title:'Checkout',
      url:metadata.url,content:'Exact\ncheckout rule.',representation:'markdown',space_key:'TEST',retrieved_at:undefined
    });
  }
  // Preserve the existing refusal of incomplete/error responses and metadata-only reads.
  for (const input of [{...envelope,truncated:true},{metadata:{...metadata,partial:true}},
    {metadata:{...metadata,content:{...metadata.content,truncated:true}}},
    {metadata:{...metadata,content:undefined}},{metadata:{...metadata,version:undefined}}])
    assert.equal(snapshotFromResult(wrapped(input)),undefined);
});

test('conflicting reads and oversize pages are reported, never truncated or overwritten',()=>{
  const state={pages:new Map(),confluenceReads:0,confluenceGaps:0,confluenceConflicts:new Set()};
  recordPage(state,result(page));recordPage(state,result(page));
  assert.equal(state.pages.size,1);
  recordPage(state,result({...page,content:'conflicting'}));
  assert.equal(state.pages.size,0);assert.equal(state.confluenceGaps,1);
  recordPage(state,result({...page,id:'102',content:'x'.repeat(4*1024*1024)}));
  assert.equal(state.pages.size,0);assert.equal(state.confluenceGaps,2);
});
