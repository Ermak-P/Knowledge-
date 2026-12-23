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
test('conflicting reads and oversize pages are reported, never truncated or overwritten',()=>{
  const state={pages:new Map(),confluenceReads:0,confluenceGaps:0,confluenceConflicts:new Set()};
  recordPage(state,result(page));recordPage(state,result(page));
  assert.equal(state.pages.size,1);
  recordPage(state,result({...page,content:'conflicting'}));
  assert.equal(state.pages.size,0);assert.equal(state.confluenceGaps,1);
  recordPage(state,result({...page,id:'102',content:'x'.repeat(62000)}));
  assert.equal(state.pages.size,0);assert.equal(state.confluenceGaps,2);
});
