const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const session = require('../session.js');

// Browser boundary simulation. This does not verify Chrome permission/picker behavior.
function createPage(store, chrome, pickers={}) {
  const nodes = new Map();
  const document = {querySelector(id) {
    if (!nodes.has(id)) nodes.set(id, {disabled:false, files:[], addEventListener(event, fn) {this[event]=fn;}});
    return nodes.get(id);
  }};
  const indexedDB = {open(name, version) {
    assert.equal(name, 'tabkeeper-settings');assert.equal(version, 1);
    const req = {};
    queueMicrotask(() => {
      req.result = {close() {}, transaction(table, mode) {
        assert.equal(table, 'settings');
        const tx = {objectStore() {return {
          get(key) {const read={};queueMicrotask(()=>{read.result=key==='directory'?store.handle:store.last;read.onsuccess();});return read;},
          put(value,key) {
            assert.ok(['directory','lastLocation'].includes(key));
            queueMicrotask(()=>{if(key==='directory')store.handle=value;else store.last=value;tx.oncomplete();});
          }
        };}};
        return tx;
      }};
      req.onsuccess();
    });
    return req;
  }};
  const writes=[];
  const context = {
    document, indexedDB, chrome, console, URLSearchParams, Date,
    location:{search:'?sourceTabId=2'},
    navigator:{locks:{request:async(name,fn)=>{assert.equal(name,'tabkeeper-save');return fn();}}},
    window:{
      showDirectoryPicker:async options=>{(store.pickers??=[]).push(['dir',options]);return store.selected;},
      showOpenFilePicker:async options=>{(store.pickers??=[]).push(['file',options]);return [store.file];},
      ...pickers
    },
    TabKeeperSession:session,
    TabKeeperFolder:{requireWritePermission:async handle=>{assert.equal(handle,store.handle);},
      writeUniqueFile:async(handle,name,contents)=>{writes.push(JSON.parse(contents));return name;}}
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../popup.js'),'utf8'),context);
  return {nodes,writes};
}
const settle = () => new Promise(resolve=>setImmediate(resolve));

test('folder selection persists, reopening retrieves it, and save uses only the current window',async()=>{
  const handle={name:'Backup',queryPermission:async()=> 'granted'};
  const store={handle:null,selected:handle};
  const calls=[];
  const chrome={runtime:{getURL:()=> 'chrome-extension://test/popup.html'},
    windows:{getCurrent:async()=>({id:9})},
    tabs:{query:async options=>{calls.push(options);return [
      {id:1,index:0,url:'https://a.example',pinned:true,active:false},
      {id:2,index:1,url:'https://b.example',pinned:false,active:false},
      {id:3,index:2,url:'chrome-extension://test/popup.html?sourceTabId=2',active:true}
    ];}}
  };
  const first=createPage(store,chrome);await settle();
  await first.nodes.get('#choose-folder').click();
  assert.equal(store.handle,handle);
  assert.match(first.nodes.get('#status').textContent,/記憶しました/);
  const reopened=createPage(store,chrome);await settle();
  assert.equal(reopened.nodes.get('#save').disabled,false);
  await reopened.nodes.get('#save').click();
  await reopened.nodes.get('#save').click();
  assert.equal(calls.length,2);assert.equal(calls[0].windowId,9);
  assert.deepEqual(reopened.writes[0].tabs,[
    {url:'https://a.example',pinned:true,active:false},
    {url:'https://b.example',pinned:false,active:true}
  ]);
  store.selected={name:'Other',queryPermission:async()=> 'granted'};
  await reopened.nodes.get('#choose-folder').click();
  assert.equal(store.handle,store.selected);
});

test('legacy JSON restores in a new window with ordered pins and active tab',async()=>{
  const calls=[];
  const chrome={windows:{create:async options=>{calls.push(['window',options]);return {id:10,tabs:[{id:100}]};}},
    tabs:{update:async(id,options)=>calls.push(['update',id,options]),
      create:async options=>{calls.push(['tab',options]);return {id:101};}}};
  const legacy={format:'tabkeeper-session',version:1,tabs:[
    {url:'https://a.example',pinned:true,active:false},
    {url:'https://b.example',pinned:false,active:true}
  ]};
  const file={name:'old.json',getFile:async()=>({size:100,text:async()=>JSON.stringify(legacy)})};
  const page=createPage({handle:null,file},chrome);await settle();
  await page.nodes.get('#choose-file').click();
  await page.nodes.get('#restore').click();
  assert.equal(calls[0][1].url,'https://a.example');
  assert.equal(calls[1][1],100);assert.equal(calls[1][2].pinned,true);
  assert.equal(calls[2][1].url,'https://b.example');assert.equal(calls[2][1].windowId,10);
  assert.equal(calls[3][1],101);assert.equal(calls[3][2].active,true);
});

test('save and restore share one persisted default location for both pickers',async()=>{
  const folder={name:'Backup',queryPermission:async()=> 'granted'};
  const legacy={format:'tabkeeper-session',version:1,tabs:[{url:'https://a.example',pinned:false,active:true}]};
  const file={name:'elsewhere.json',getFile:async()=>({size:100,text:async()=>JSON.stringify(legacy)})};
  const store={handle:null,last:null,selected:folder,file};
  const chrome={runtime:{getURL:()=> 'chrome-extension://test/popup.html'},
    windows:{getCurrent:async()=>({id:9}),create:async()=>({id:10,tabs:[{id:100}]})},
    tabs:{query:async()=>[{id:1,index:0,url:'https://a.example',pinned:false,active:true}],
      update:async()=>{},create:async()=>({id:101})}};

  // Nothing remembered yet: fall back to the picker id.
  const page=createPage(store,chrome);await settle();
  await page.nodes.get('#choose-folder').click();
  assert.equal(JSON.stringify(store.pickers.at(-1)),JSON.stringify(['dir',{mode:'readwrite',id:'tabkeeper-backup'}]));
  assert.equal(store.last,folder);

  // After choosing/saving to the folder, the restore picker starts there too.
  await page.nodes.get('#save').click();
  assert.equal(store.last,folder);
  await page.nodes.get('#choose-file').click();
  assert.equal(store.pickers.at(-1)[1].startIn,folder);
  // Selecting alone does not move the default; a completed restore does.
  assert.equal(store.last,folder);
  await page.nodes.get('#restore').click();
  assert.equal(store.last,file);

  // Reopened page: both pickers start at the restored file's folder.
  const reopened=createPage(store,chrome);await settle();
  await reopened.nodes.get('#choose-file').click();
  assert.equal(store.pickers.at(-1)[1].startIn,file);
  await reopened.nodes.get('#choose-folder').click();
  assert.equal(store.pickers.at(-1)[1].startIn,file);
});

test('a stale remembered location falls back to the default picker',async()=>{
  const stale={name:'Gone'};
  const folder={name:'New',queryPermission:async()=> 'granted'};
  const store={handle:null,last:stale,selected:folder,pickers:[]};
  const page=createPage(store,{},{
    showDirectoryPicker:async options=>{
      store.pickers.push(options);
      if(options.startIn===stale) throw Object.assign(new Error('missing'),{name:'NotFoundError'});
      return folder;
    }
  });await settle();
  await page.nodes.get('#choose-folder').click();
  const starts=store.pickers.map(o=>o.startIn??o.id);assert.equal(starts.length,2);assert.equal(starts[0],stale);assert.equal(starts[1],'tabkeeper-backup');
  assert.equal(store.handle,folder);assert.equal(store.last,folder);
});
