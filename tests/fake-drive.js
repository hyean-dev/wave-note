// fake Drive + fake Capacitor for the web layer
const http=require('http'),fsn=require('fs'),path=require('path');
const ROOT=path.join(__dirname,'..');
exports.serve=()=>new Promise(r=>{const s=http.createServer((q,a)=>{let p=decodeURIComponent(q.url.split('?')[0]);if(p.endsWith('/'))p+='index.html';const f=path.join(ROOT,p);if(!fsn.existsSync(f)){a.statusCode=404;return a.end()}a.setHeader('content-type',{'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.json':'application/json'}[path.extname(f)]||'application/octet-stream');fsn.createReadStream(f).pipe(a)}).listen(0,()=>r(s))});
class Drive{constructor(){this.f=new Map();this.log=[];this.n=0;this.t=Date.now()-1e8;this.calls=[];this.fail=null;this.loseNext=false}
 now(){return new Date(this.t+=1000).toISOString()}
 add(name,parent,text,dir){const id='id'+(++this.n);this.f.set(id,{id,name,parents:[parent],mimeType:dir?'application/vnd.google-apps.folder':'text/markdown',modifiedTime:this.now(),text:text||'',trashed:false});this.log.push(id);return id}
 edit(id,text){const x=this.f.get(id);x.text=text;x.modifiedTime=this.now();this.log.push(id)}
 pathAdd(p,text){const parts=p.split('/');let par='V';for(const d of parts.slice(0,-1)){let x=[...this.f.values()].find(f=>f.name===d&&f.parents[0]===par);par=x?x.id:this.add(d,par,'',true)}return this.add(parts.at(-1),par,text)}
 by(n){return [...this.f.values()].filter(f=>f.name===n&&!f.trashed)}
 pub(x){return {id:x.id,name:x.name,mimeType:x.mimeType,modifiedTime:x.modifiedTime,size:String(Buffer.byteLength(x.text)),parents:x.parents,trashed:x.trashed}}
 async handle(route){const q=route.request(),u=new URL(q.url()),m=q.method();const p=u.pathname;this.calls.push(m+' '+p);
  const J=(o,s=200)=>route.fulfill({status:s,contentType:'application/json',headers:{'access-control-allow-origin':'*'},body:JSON.stringify(o)});
  if(m==='OPTIONS')return route.fulfill({status:204,headers:{'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'*'}});
  if(this.fail){const s=this.fail(m,p,u);if(s)return J({error:{message:'x'}},s)}
  if(p.endsWith('/startPageToken'))return J({startPageToken:String(this.log.length+1)});
  if(p.endsWith('/changes')){const i=+u.searchParams.get('pageToken')-1;return J({newStartPageToken:String(this.log.length+1),changes:[...new Set(this.log.slice(i))].map(id=>({fileId:id,removed:false,file:this.pub(this.f.get(id))}))})}
  const id=(p.match(/\/files\/([^/]+)/)||[])[1];
  if(m==='GET'&&!id){const s=u.searchParams.get('q');const par=(s.match(/'([^']+)' in parents/)||[])[1],name=(s.match(/name='((?:\\.|[^'])*)'/)||[])[1]?.replace(/\\(.)/g,'$1');return J({files:[...this.f.values()].filter(x=>!x.trashed&&(!par||x.parents[0]===par)&&(!name||x.name===name)).map(x=>this.pub(x))})}
  const x=this.f.get(id);
  if(m==='GET'){if(!x)return J({error:{message:'nf'}},404);if(u.searchParams.get('alt'))return route.fulfill({status:200,headers:{'access-control-allow-origin':'*'},contentType:'text/plain; charset=utf-8',body:x.text});return J(this.pub(x))}
  const body=(q.postDataBuffer()||Buffer.from('')).toString();let r;
  if(m==='POST'){if(p.includes('/upload/')){const parts=body.split(/\r\n--wave|^--wave/);const meta=JSON.parse(parts[1].split('\r\n\r\n')[1]);const c=parts[2];const nid=this.add(meta.name,meta.parents[0],c.slice(c.indexOf('\r\n\r\n')+4));r=this.f.get(nid)}else{const b=JSON.parse(body);r=this.f.get(this.add(b.name,b.parents[0],'',b.mimeType.includes('folder')))}}
  if(m==='PATCH'){if(p.includes('/upload/'))this.edit(id,body);else{const b=JSON.parse(body);if(b.name)x.name=b.name;const a=u.searchParams.get('addParents');if(a)x.parents=[a];this.log.push(id)}r=x}
  if(this.loseNext){this.loseNext=false;return route.abort()}
  return J(this.pub(r))}}
exports.Drive=Drive;
exports.initScript=()=>{localStorage.getItem('wavenote.settings')||localStorage.setItem('wavenote.settings',JSON.stringify({driveRoot:{id:'V',name:'시험 볼트'}}));window.__nat=[];window.__share=null;window.Capacitor={isNativePlatform:()=>true,nativePromise:async(p,m,o)=>{window.__nat.push([p,m,o]);if(m==='authorize'){if(window.__needUi&&!o.interactive)throw {code:'NEEDS_UI',message:'x'};return{accessToken:'t'+Math.random()}}if(m==='takeShared'){const s=window.__share;window.__share=null;return s||{}}return {}}}};
