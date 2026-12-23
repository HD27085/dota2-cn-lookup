import assert from 'node:assert/strict';
import {readFile}from'node:fs/promises';
import vm from'node:vm';
const code=await readFile('theme.js','utf8');
const context=vm.createContext({globalThis:{},Intl,console});vm.runInContext(code,context);const theme=context.globalThis.DotaTheme;
const own = value => value && Object.assign({}, value);
const hexes=/(?:#[0-9a-f]{6})/g;
assert.ok(theme);assert.equal(theme.PRESETS.length,6);assert.equal(theme.DEFAULT_ID,'amber');
assert.equal(theme.colorsFrom({bg:'#101115',accent:'#f2bd81',text:'#eeece8',bad:'x'}).bg,'#101115');
assert.equal(theme.colorsFrom({bg:'red; color:#000',accent:'#fff',text:'#eee'}),null);
for (const p of theme.PRESETS) {
  const t=theme.tokens(p); assert.equal(t['--bg'],p.bg);assert.equal(t['--accent'],p.accent);assert.equal(t['--text'],p.text);
  assert.ok(theme.readable(p),p.id);assert.ok((t['--muted'].match(hexes)||[]).length===1);assert.ok(theme.contrast(t['--muted'],p.bg)>=4.5,p.id+' muted');
  assert.ok(theme.contrast(t['--quiet'],p.bg)>=3.5,p.id+' quiet');assert.ok(['#17130d','#fffaf4'].includes(t['--accent-ink']),p.id+' ink');
  assert.ok(theme.contrast(p.accent,t['--accent-ink'])>=4.5,p.id+' button');assert.ok((t['--surface'].match(hexes)||[]).length===1);
}
const custom={bg:'#112233',accent:'#f4f4f4',text:'#ffffff'}; assert.equal(theme.readable(custom),true);assert.notEqual(theme.tokens(custom)['--surface'],custom.bg);
assert.equal(theme.readable({bg:'#111111',accent:'#999999',text:'#cccccc'}),false, 'quiet text must be readable on raised cards as well as the page background');
for(const value of Object.values(theme.tokens(theme.PRESETS[5])))assert.ok(typeof value==='string');
assert.ok(theme.PRESETS.every(preset=>theme.readable(preset)===true));
for(const colors of [{...custom,text:'#222'}, {...custom,text:'#000000'}, {...custom,accent:'#202020'}, {...custom,bg:'#999999',text:'#eeeeee',accent:'#eeeeee'}]) assert.equal(theme.readable(colors),false,JSON.stringify(colors));
for(const color of ['#fff','#11223344','12abef','rgb(1,2,3)','#gggggg','']) assert.equal(theme.colorsFrom({bg:color,accent:'#abc123',text:'#ffffff'}),null);
const extra = new Map([[theme.STORE_KEY,JSON.stringify(custom)]]);
for(const stored of [null,'', '{}','{bad','[]','null',JSON.stringify(custom),JSON.stringify({...custom,text:'#222'}),JSON.stringify({...custom,bg:'#000000',accent:'#000000'})]) {
 const values=new Map();if(stored!==null)values.set(theme.STORE_KEY,stored);const got=theme.readColors({getItem:key=>values.get(key)??null});
 assert.deepEqual(own(got),stored===JSON.stringify(custom)?custom:own(theme.colorsFrom(theme.PRESETS[0])));
}
assert.deepEqual(own(theme.readColors({getItem(key){return extra.get(key);}})), custom);
assert.deepEqual(own(theme.readColors({getItem(){throw Error('blocked')}})),own(theme.colorsFrom({bg:'#101115',accent:'#f2bd81',text:'#eeece8'})));
const props=new Map(),meta={content:'',setAttribute(key,value){if(key==='content')this.content=value;}};const root={style:{setProperty:(k,v)=>props.set(k,v),removeProperty:k=>props.delete(k),set colorScheme(v){props.set('color-scheme',v);},get colorScheme(){return props.get('color-scheme');}},dataset:{}};
const doc={documentElement:root,querySelector:()=>meta};theme.apply(root,doc,theme.PRESETS[0]);assert.equal(props.size,0);assert.equal(meta.content,'#101115');
theme.apply(root,doc,custom);assert.equal(props.get('--accent'),'#f4f4f4');assert.equal(props.get('color-scheme'),'dark');assert.equal(root.dataset.theme,'custom');assert.notEqual(props.get('--surface'),'#112233');assert.equal(meta.content,'#112233');
theme.apply(root,doc,theme.PRESETS[5]);assert.equal(props.get('color-scheme'),'light');assert.equal(root.dataset.theme,'paper');
console.log('PASS theme palette validation, contrast and CSS token derivation');
{
 const bootProps=new Map();const bootRoot={style:{setProperty:(k,v)=>bootProps.set(k,v),removeProperty:k=>bootProps.delete(k)},dataset:{}};
 const bootMeta={content:'',setAttribute(k,v){if(k==='content')this.content=v;}};
 const bootListeners=[];const bootWindow={localStorage:{getItem:key=>key===theme.STORE_KEY?JSON.stringify(theme.PRESETS[1]):null}};
 const bootDoc={documentElement:bootRoot,readyState:'loading',querySelector:()=>bootMeta,addEventListener:(type,fn,options)=>bootListeners.push({type,fn,options})};
 const bootContext=vm.createContext({globalThis:bootWindow,document:bootDoc,console});vm.runInContext(code,bootContext);
 assert.equal(bootProps.get('--accent'),'#8ed4eb');assert.equal(bootRoot.dataset.theme,'glacier');assert.equal(bootMeta.content,theme.PRESETS[1].bg);
 assert.equal(bootListeners.length,1);assert.equal(bootListeners[0].type,'DOMContentLoaded');assert.equal(bootListeners[0].options.once,true);
}
console.log('PASS saved colors are applied synchronously before DOM parsing finishes');

function createHarness(initial=null, blockStorage=false) {
 const nodes=new Map();const root={style:{setProperty(){},removeProperty(){}},dataset:{},classList:{add(){},toggle(){}}};const meta={setAttribute(){}};
 class Node {
  constructor(tag){this.tag=tag;this.listeners={};this.attrs={};this.dataset={};this.children=[];this.value='';this.textContent='';this.hidden=false;this.disabled=false;this.open=false;this.className='';this.focused=false;this.classList={add(){},toggle(){}};this.style={};}
  append(...nodes){this.children.push(...nodes);} setAttribute(k,v){this.attrs[k]=String(v);} getAttribute(k){return this.attrs[k]??null;} addEventListener(t,f){this.listeners[t]=f;} emit(t,event={}){const original=event.preventDefault;const e={...event,target:this,defaultPrevented:false,preventDefault(){e.defaultPrevented=true;original?.call(event);}};this.listeners[t]?.(e);return e;} focus(){this.focused=true;} showModal(){this.open=true;} close(){if(!this.open)return;this.open=false;this.emit('close');}
 }
 for(const id of ['theme-open','theme-dialog','theme-close','theme-presets','theme-bg','theme-accent','theme-text','theme-apply','theme-reset','theme-status'])nodes.set(id,new Node(id));
 nodes.get('theme-bg').value='#101115';nodes.get('theme-accent').value='#f2bd81';nodes.get('theme-text').value='#eeece8';
 const stored=new Map(initial?[[theme.STORE_KEY,JSON.stringify(initial)]]:[]);
 const storage={getItem:k=>stored.get(k)??null,setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)};
 const win={localStorage:blockStorage?{getItem(){throw Error('blocked');},setItem(){throw Error('blocked');}}:storage,listeners:{},addEventListener(t,f){this.listeners[t]=f;}};
 const doc={documentElement:root,getElementById:id=>nodes.get(id),createElement:tag=>new Node(tag),querySelector:()=>meta};theme.setupThemeDialog(doc,win);
 return {nodes,root,doc,stored,win};
}
{
 const h=createHarness();const n=h.nodes;n.get('theme-open').emit('click');assert.equal(n.get('theme-dialog').open,true);assert.equal(n.get('theme-presets').children.length,6);assert.equal(n.get('theme-apply').disabled,true);assert.match(n.get('theme-status').textContent,/当前配色：经典琥珀/);
 n.get('theme-accent').value='#8ed4eb';n.get('theme-accent').emit('input');assert.equal(n.get('theme-apply').disabled,false); // draft preview is not saved.
 assert.equal(h.stored.size,0);n.get('theme-apply').emit('click');assert.equal(h.stored.size,1);assert.match(h.stored.get(theme.STORE_KEY),/#8ed4eb/);assert.match(n.get('theme-status').textContent,/已应用/);assert.equal(n.get('theme-apply').disabled,true);
 n.get('theme-bg').value='#777777';n.get('theme-text').value='#888888';n.get('theme-accent').emit('input');assert.equal(n.get('theme-apply').disabled,true);assert.match(n.get('theme-status').textContent,/文字与背景.*均需至少 4\.5:1/);assert.match(h.stored.get(theme.STORE_KEY),/#8ed4eb/);
 n.get('theme-close').emit('click');assert.equal(n.get('theme-open').focused,true);n.get('theme-open').emit('click');assert.equal(n.get('theme-accent').value,'#8ed4eb');assert.match(n.get('theme-status').textContent,/当前配色：自定义/); // reopening cancels unsaved draft instead of leaking it.
 n.get('theme-reset').emit('click');assert.equal(h.stored.size,0);assert.equal(n.get('theme-bg').value,'#101115');assert.match(n.get('theme-status').textContent,/恢复默认/);
 n.get('theme-accent').value='#aa2266';n.get('theme-accent').emit('input');n.get('theme-apply').emit('click');h.win.listeners.storage({key:theme.STORE_KEY,storageArea:{getItem:()=>null}});assert.equal(n.get('theme-accent').value,'#f2bd81');
}
{
 const blocked=createHarness(null,true);blocked.nodes.get('theme-bg').value='#202020';blocked.nodes.get('theme-text').value='#eeeeee';blocked.nodes.get('theme-bg').emit('input');blocked.nodes.get('theme-apply').emit('click');assert.match(blocked.nodes.get('theme-status').textContent,/禁止本地保存/);
}
{
 const presetSaved=createHarness(theme.PRESETS[1]);const n=presetSaved.nodes;n.get('theme-open').emit('click');assert.equal(n.get('theme-presets').children.filter(x=>x.getAttribute('aria-pressed')==='true').length,1);n.get('theme-presets').children[2].emit('click');assert.equal(n.get('theme-accent').value,theme.PRESETS[2].accent);assert.equal(presetSaved.stored.size,1);
}
// A bad draft is discarded on close and the original unsaved state stays untouched.
{
 const h=createHarness();const n=h.nodes;n.get('theme-open').emit('click');n.get('theme-accent').value='#8ed4eb';n.get('theme-accent').emit('input');n.get('theme-close').emit('click');n.get('theme-open').emit('click');assert.equal(n.get('theme-accent').value,'#f2bd81');assert.equal(n.get('theme-apply').disabled,true);assert.equal(h.stored.size,0);
 n.get('theme-accent').value='#ffaabb';n.get('theme-accent').emit('input');const cancel=n.get('theme-dialog').emit('cancel');assert.equal(cancel.defaultPrevented,true);assert.equal(n.get('theme-dialog').open,false);assert.equal(n.get('theme-open').focused,true);assert.equal(h.stored.size,0);
}
console.log('PASS applying presets, draft cancellation, invalid contrast rejection, storage fallback and reset');
