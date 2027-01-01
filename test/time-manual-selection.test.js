import vm from "node:vm";
import assert from "node:assert/strict";
import { beforeAll, describe, it } from "vitest";
import { FakeDb } from "./fake-db";
import { buildHierarchy, call, setupOwner } from "./phase2-helpers";

// Exercise the actual /app/time page's inline script against a minimal DOM and
// an injected fixture API. No live network, account, or production mutation.
let script;
beforeAll(async () => {
  const db = new FakeDb();
  const owner = await setupOwner(db);
  const res = await call(db, "/app/time", { cookie: owner.cookie });
  assert.equal(res.status, 200);
  const html = await res.text();
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  script = scripts.find(code => code.includes("function computeWeekStart"));
  assert.ok(script, "time-page script must be present");
});
const projectList=Array.from({length:21},(_,i)=>({id:'p'+(i+1),path:'/projects/p'+(i+1),name:'P'+(i+1)}));
class El {
 constructor(tag='div'){this.tag=tag;this.children=[];this._value='';this.style={};this.disabled=false;this.textContent='';}
 set innerHTML(x){this.children=[];this._value=''}get innerHTML(){return ''}
 set value(x){this._value=this.tag==='select'&&!this.children.some(c=>c.value===x)?'':x}get value(){return this._value}
 appendChild(x){this.children.push(x);if(this.tag==='select'&&this.children.length===1)this._value=x.value;return x}
 append(...x){x.forEach(y=>this.appendChild(y))}
 reset(){}scrollIntoView(){}
}
const setup=async({fail=false}={})=>{
 const els=new Map(),projectTasks=new Map(projectList.map((p,i)=>[p.path,i===0?[{id:'task-a',title:'A'}]:i===20?[{id:'task-z',title:'Z'}]:[]]));
 const $=id=>{if(!els.has(id))els.set(id,new El(['mTask','tProject','tTask'].includes(id)?'select':'div'));return els.get(id)};
 let init, writes=[],failed=false,blocked=null,blockAll=null,activeReads=0,peakReads=0;
 const waitFor=(waiter,signal)=>new Promise((resolve,reject)=>{
  const abort=()=>reject(new Error('fixture aborted'));
  if(signal?.aborted){abort();return}
  signal?.addEventListener('abort',abort,{once:true});
  waiter.then(resolve,reject).finally(()=>signal?.removeEventListener('abort',abort));
 });
 const ui={$,
  projects:()=>projectList,
  currentProject:()=>projectList[0],
  tenantPath:()=>'/tenants/demo',
  addDays:(s,n)=>new Date(new Date(s+'T00:00:00Z').getTime()+n*86400000).toISOString().slice(0,10),
  todayStr:()=> '2026-12-24',localDate:d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-'),fmtHM:()=>'',fmtHMS:()=>'',toast:()=>{},refreshTimerChip:async()=>{},
  fillSelect(sel,arr,val,label){sel.innerHTML='';for(const x of arr){let o=new El('option');o.value=val(x);o.textContent=label(x);sel.appendChild(o)}},
  jsonOpts:(method,body)=>({method,body}),onReady:f=>init=f,
  api:async(path,opts)=>{if(opts?.method){writes.push({path,method:opts.method,body:JSON.parse(JSON.stringify(opts.body??{}))});return {}}
   if(path.includes('/time-entries?'))return {entries:[]}
   if(path.endsWith('/tasks')){
    activeReads++;peakReads=Math.max(peakReads,activeReads);
    try {
     if(blockAll)await waitFor(blockAll,opts?.signal);
     else if(blocked&&path==='/projects/p1/tasks'){const waiter=blocked;blocked=null;await waitFor(waiter,opts?.signal);}
     if(failed&&path==='/projects/p1/tasks')throw Error('fixture fetch failed');
     return {tasks:projectTasks.get(path.slice(0,-6))??[]};
    }finally{activeReads--}
   }
   throw Error('unexpected fixture route '+path);
  }
 };
 const ctx=vm.createContext({window:{KosuUI:ui},document:{createElement:t=>new El(t),getElementById:$},KOSU_WEEK_START_DOW:1,Date,Map,AbortController,console,confirm:()=>false},{codeGeneration:{strings:false,wasm:false}});
 vm.runInContext(script,ctx);
 await init();
 const evalIn=s=>vm.runInContext(s,ctx);
 const startEdit=async(taskId,times={})=>{ctx.entry={id:'entry-1',task_id:taskId,started_at:'2026-12-24T09:00:00Z',ended_at:'2026-12-24T10:00:00Z',...times};evalIn('startEdit(entry)');await new Promise(r=>setImmediate(r));};
 const submitCurrent=async()=>{await $('manualForm').onsubmit({preventDefault(){}});return writes.at(-1)};
 const submit=async()=>{if(!$('mDate').value)$('mDate').value='2026-12-24';$('mStart').value='09:00';$('mEnd').value='10:30';return submitCurrent()};
 return {$,writes,startEdit,submit,submitCurrent,evalIn,projectTasks,setFail:x=>failed=x,
  activeReads:()=>activeReads,peakReads:()=>peakReads,
  blockNext:()=>{let release;blocked=new Promise(r=>release=r);return release},
  blockAllReads:()=>{let release;peakReads=activeReads;blockAll=new Promise(r=>release=r);return ()=>{blockAll=null;release()}}
 };
};
const localTime=(day,h,m,s=0)=>new Date(2026,11,day,h,m,s).toISOString();
const tests=[
 ['refresh keeps the explicit reassignment when the task remains available',async()=>{let x=await setup();await x.startEdit('task-z');x.$('mTask').value='task-a';await x.$('manualRefresh').onclick();assert.equal(x.$('mTask').value,'task-a');let r=await x.submitCurrent();assert.deepEqual(r.body,{task_id:'task-a'})}],
 ['refresh keeps an explicit detach',async()=>{let x=await setup();await x.startEdit('task-a');x.$('mTask').value='__detach__';await x.$('manualRefresh').onclick();assert.equal(x.$('mTask').value,'__detach__');let r=await x.submitCurrent();assert.deepEqual(r.body,{task_id:null})}],
 ['refresh keeps explicit new-entry task selection and uses the fresh route',async()=>{let x=await setup();x.$('mTask').value='task-a';x.projectTasks.set('/projects/p1',[]);x.projectTasks.set('/projects/p2',[{id:'task-a',title:'A moved'}]);await x.$('manualRefresh').onclick();assert.equal(x.$('mTask').value,'task-a');let r=await x.submit();assert.equal(r.path,'/projects/p2/tasks/task-a/time-entries')}],
 ['while refreshing an explicit reassignment, time-only fallback must not write',async()=>{let x=await setup();await x.startEdit('task-z');x.$('mTask').value='task-a';let release=x.blockAllReads();const loading=x.$('manualRefresh').onclick();try{await new Promise(r=>setImmediate(r));assert.equal(x.$('manualSubmit').disabled,true);await x.submit();assert.equal(x.writes.length,0)}finally{release();await loading}}],
 ['missing selected task is not silently replaced by keep; explicit keep restores time edit',async()=>{let x=await setup();await x.startEdit('task-z');x.$('mTask').value='task-a';x.projectTasks.set('/projects/p1',[]);await x.$('manualRefresh').onclick();assert.equal(x.$('mTask').value,'task-a');assert.equal(x.$('manualSubmit').disabled,true);await x.submit();assert.equal(x.writes.length,0);x.$('mTask').value='';x.$('mTask').onchange?.();assert.equal(x.$('manualSubmit').disabled,false);let r=await x.submit();assert.equal(x.writes.length,1);assert.equal(Object.hasOwn(r.body,'task_id'),false)}],
 ['missing selection is restored only when a later refresh returns the task',async()=>{let x=await setup();await x.startEdit('task-z');x.$('mTask').value='task-a';x.setFail(true);await x.$('manualRefresh').onclick();assert.equal(x.$('manualSubmit').disabled,true);x.setFail(false);await x.$('manualRefresh').onclick();assert.equal(x.$('mTask').value,'task-a');assert.equal(x.$('manualSubmit').disabled,false);let r=await x.submitCurrent();assert.deepEqual(r.body,{task_id:'task-a'})}],
 ['task-only reassignment preserves exact same-day timestamps',async()=>{let x=await setup();x.projectTasks.set('/projects/p1',[{id:'task-a',title:'A'},{id:'task-b',title:'B'}]);await x.startEdit('task-a',{started_at:localTime(24,10,15,47),ended_at:localTime(24,11,10,12)});x.$('mTask').value='task-b';let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{task_id:'task-b'})}],
 ['task-only reassignment of an overnight entry does not reject or change time',async()=>{let x=await setup();x.projectTasks.set('/projects/p1',[{id:'task-a',title:'A'},{id:'task-b',title:'B'}]);await x.startEdit('task-a',{started_at:localTime(24,23,50,18),ended_at:localTime(25,0,10,49)});x.$('mTask').value='task-b';let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{task_id:'task-b'})}],
 ['detach an overnight record without changing either timestamp',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,23,50,18),ended_at:localTime(25,0,10,49)});x.$('mTask').value=x.$('mTask').children.find(a=>a.textContent.includes('解除')).value;let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{task_id:null})}],
 ['detach a second-precision same-day record without changing time',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,10,15,47),ended_at:localTime(24,11,10,12)});x.$('mTask').value=x.$('mTask').children.find(a=>a.textContent.includes('解除')).value;let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{task_id:null})}],
 ['an unchanged edit does not PATCH or round timestamps',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,10,15,47),ended_at:localTime(24,11,10,12)});await x.submitCurrent();assert.equal(x.writes.length,0)}],

 ['changing only the end time keeps the exact original start and task',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,10,15,47),ended_at:localTime(24,11,10,12)});x.$('mEnd').value='11:25';let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{ended_at:localTime(24,11,25)})}],
 ['changing only the start time keeps the exact original end and task',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,10,15,47),ended_at:localTime(24,11,10,12)});x.$('mStart').value='10:20';let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{started_at:localTime(24,10,20)})}],
 ['changing the date of a same-day entry moves both endpoints',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,10,15,47),ended_at:localTime(24,11,10,12)});x.$('mDate').value='2026-12-25';x.$('mDate').onchange?.();let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{started_at:localTime(25,10,15,47),ended_at:localTime(25,11,10,12)})}],
 ['overnight form exposes the actual end date and allows changing only end time',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,23,50,18),ended_at:localTime(25,0,10,49)});assert.equal(x.$('mEndDate').value,'2026-12-25');x.$('mEnd').value='00:30';let r=await x.submitCurrent();assert.equal(x.writes.length,1);assert.deepEqual(r.body,{ended_at:localTime(25,0,30)})}],
 ['changing only the overnight start time keeps the exact end',async()=>{let x=await setup();await x.startEdit('task-a',{started_at:localTime(24,23,50,18),ended_at:localTime(25,0,10,49)});x.$('mStart').value='23:45';let r=await x.submitCurrent();assert.deepEqual(r.body,{started_at:localTime(24,23,45)})}],
 ['an explicitly selected end date can create an overnight record',async()=>{let x=await setup();x.$('mTask').value='task-a';x.$('mDate').value='2026-12-24';x.$('mStart').value='23:50';x.$('mEndDate').value='2026-12-25';x.$('mEnd').value='00:10';let r=await x.submitCurrent();assert.equal(r.method,'POST');assert.deepEqual(r.body,{started_at:localTime(24,23,50),ended_at:localTime(25,0,10)})}],
 ['an earlier same-day end time is not guessed to mean tomorrow',async()=>{let x=await setup();x.$('mTask').value='task-a';x.$('mDate').value='2026-12-24';x.$('mStart').value='23:50';x.$('mEndDate').value='2026-12-24';x.$('mEnd').value='00:10';await x.submitCurrent();assert.equal(x.writes.length,0);assert.match(x.$('msg').textContent,/終了は開始より後/)}],
 ['new entry default end date follows a changed start date, but an explicit distinct end date does not',async()=>{let x=await setup();assert.equal(x.$('mEndDate').value,'2026-12-24');x.$('mDate').value='2026-12-23';x.$('mDate').onchange?.();assert.equal(x.$('mEndDate').value,'2026-12-23');x.$('mEndDate').value='2026-12-25';x.$('mDate').value='2026-12-24';x.$('mDate').onchange?.();assert.equal(x.$('mEndDate').value,'2026-12-25')}],
 ['unknown association remains untouched on time-only edit',async()=>{let x=await setup();await x.startEdit('task-missing');let r=await x.submit();assert.equal(r.method,'PATCH');assert.equal(Object.hasOwn(r.body,'task_id'),false)}],
 ['unlinked entry does not silently attach first task',async()=>{let x=await setup();await x.startEdit(null);let r=await x.submit();assert.equal(r.method,'PATCH');assert.equal(Object.hasOwn(r.body,'task_id'),false)}],
 ['known association time-only edit omits task mutation',async()=>{let x=await setup();await x.startEdit('task-a');let r=await x.submit();assert.equal(Object.hasOwn(r.body,'task_id'),false)}],
 ['time edit can explicitly select another known task',async()=>{let x=await setup();x.projectTasks.set('/projects/p1',[{id:'task-a',title:'A'},{id:'task-b',title:'B'}]);await x.startEdit('task-a');x.$('mTask').value='task-b';let r=await x.submit();assert.equal(r.body.task_id,'task-b')}],
 ['explicit detach remains distinct from preserving',async()=>{let x=await setup();await x.startEdit('task-a');let op=x.$('mTask').children.find(a=>a.textContent.includes('解除'));assert.ok(op,'missing explicit detach choice');x.$('mTask').value=op.value;let r=await x.submit();assert.equal(r.body.task_id,null)}],
 ['task created after initial index is routed by current select generation',async()=>{let x=await setup();x.projectTasks.set('/projects/p1',[{id:'new-task',title:'New'}]);await x.evalIn('fillManualTasks()');x.$('mTask').value='new-task';let r=await x.submit();assert.equal(r?.path,'/projects/p1/tasks/new-task/time-entries')}],
 ['fetch failure does not create an entry using stale selection',async()=>{let x=await setup();x.setFail(true);await x.evalIn('fillManualTasks()');x.$('mTask').value='task-a';await x.submit();assert.equal(x.writes.length,0)}],
 ['new entry requires explicit selection',async()=>{let x=await setup();await x.submit();assert.equal(x.writes.length,0)}],
 ['project beyond first 20 keeps original association',async()=>{let x=await setup();await x.startEdit('task-z');let r=await x.submit();assert.equal(Object.hasOwn(r.body,'task_id'),false)}],
 ['new entry may select a task from project 21',async()=>{let x=await setup();x.$('mTask').value='task-z';let r=await x.submit();assert.equal(r?.path,'/projects/p21/tasks/task-z/time-entries')}],
 ['new entry during a pending task load cannot write',async()=>{let x=await setup();let release=x.blockNext();const loading=x.evalIn('fillManualTasks()');try{await new Promise(r=>setImmediate(r));await x.submit();assert.equal(x.writes.length,0)}finally{release();await loading}}],
 ['time-only editing saves while unrelated task reads remain pending',async()=>{let x=await setup();let release=x.blockNext();try{await x.startEdit('task-a');assert.equal(x.activeReads(),1);const disabled=x.$('manualSubmit').disabled;const r=await x.submit();assert.equal(disabled,false);assert.equal(x.writes.length,1);assert.equal(r.method,'PATCH');assert.equal(Object.hasOwn(r.body,'task_id'),false)}finally{release()}}],
 ['time-only save finishes while task reads remain pending',async()=>{let x=await setup();let release=x.blockAllReads();let submission;try{await x.startEdit('task-a');submission=x.submit();const completed=await Promise.race([submission.then(()=>true),new Promise(r=>setImmediate(()=>r(false)))]);assert.equal(x.writes.length,1);assert.equal(completed,true);assert.equal(Object.hasOwn(x.writes[0].body,'task_id'),false)}finally{release();await submission}}],
 ['explicit detach is rejected while the list is pending',async()=>{let x=await setup();let release=x.blockNext();try{await x.startEdit('task-a');const detach=x.$('mTask').children.find(a=>a.textContent.includes('解除'));x.$('mTask').value=detach.value;await x.submit();assert.equal(x.writes.length,0)}finally{release()}}],
 ['repeated refresh cannot add task reads while the manual list is pending',async()=>{let x=await setup();let release=x.blockAllReads();const loading=x.evalIn('fillManualTasks()');let pending=[];try{await new Promise(r=>setImmediate(r));assert.equal(x.activeReads(),4);pending=[x.$('manualRefresh').onclick(),x.$('manualRefresh').onclick()];await new Promise(r=>setImmediate(r));assert.equal(x.$('manualRefresh').disabled,true);assert.equal(x.activeReads(),4);assert.equal(x.peakReads(),4)}finally{release();await Promise.all([loading,...pending])}assert.equal(x.$('manualRefresh').disabled,false)}],
 ['changing the edited entry cancels the superseded manual-list reads',async()=>{let x=await setup();let release=x.blockAllReads();try{await x.startEdit('task-a');assert.equal(x.activeReads(),4);await x.startEdit('task-z');assert.equal(x.activeReads(),4);assert.equal(x.$('mTask').disabled,true)}finally{release();await new Promise(r=>setImmediate(r))}assert.equal(x.$('mTask').disabled,false);assert.equal(x.$('mTask').value,'')}],
 ['cancelled load must not change current edit association',async()=>{let x=await setup();let release=x.blockNext();const loading=x.evalIn('fillManualTasks()');await new Promise(r=>setImmediate(r));await x.startEdit('task-a');release();await loading;await x.submit();let r=x.writes.at(-1);assert.equal(r.method,'PATCH');assert.equal(Object.hasOwn(r.body,'task_id'),false)}],
 ['fetch failure still permits time only PATCH without changing association',async()=>{let x=await setup();x.setFail(true);await x.startEdit('task-missing');let r=await x.submit();assert.equal(r.method,'PATCH');assert.equal(Object.hasOwn(r.body,'task_id'),false)}],
 ['retry after a partial failure enables explicit new recording',async()=>{let x=await setup();x.setFail(true);await x.evalIn('fillManualTasks()');x.setFail(false);assert.equal(typeof x.$('manualRefresh').onclick,'function');await x.$('manualRefresh').onclick();x.$('mTask').value='task-a';let r=await x.submit();assert.equal(r?.path,'/projects/p1/tasks/task-a/time-entries')}],
];

describe("manual association-only PATCH through the actual API", () => {
  for (const [label, started, ended] of [
    ["same-day seconds", localTime(24,10,15,47), localTime(24,11,10,12)],
    ["overnight seconds", localTime(24,23,50,18), localTime(25,0,10,49)],
  ]) it(label, async () => {
    const db = new FakeDb();
    const owner = await setupOwner(db);
    const h = await buildHierarchy(db, owner.cookie);
    const createTask = async title => {
      const res = await call(db, h.projectPath + "/tasks", {method:"POST",cookie:owner.cookie,body:{title}});
      assert.equal(res.status,201);
      return (await res.json()).task.id;
    };
    const a = await createTask("A");
    const b = await createTask("B");
    const created = await call(db, h.projectPath + "/tasks/" + a + "/time-entries", {
      method:"POST",cookie:owner.cookie,body:{started_at:started,ended_at:ended},
    });
    assert.equal(created.status,201);
    const original = (await created.json()).entry;
    const assertSameTimes = entry => {
      assert.equal(entry.started_at,original.started_at);
      assert.equal(entry.ended_at,original.ended_at);
      assert.equal(entry.duration_seconds,original.duration_seconds);
    };
    const reassign = await setup();
    reassign.projectTasks.set("/projects/p1", [{id:a,title:"A"},{id:b,title:"B"}]);
    await reassign.startEdit(a,{started_at:started,ended_at:ended});
    reassign.$("mTask").value=b;
    const reassignment=(await reassign.submitCurrent()).body;
    assert.deepEqual(reassignment,{task_id:b});
    const patch=async body=>{
      const res=await call(db,h.tenantPath+"/time-entries/"+original.id,{method:"PATCH",cookie:owner.cookie,body});
      assert.equal(res.status,200);
      return (await res.json()).entry;
    };
    const moved=await patch(reassignment);
    assert.equal(moved.task_id,b);
    assertSameTimes(moved);
    const detach=await setup();
    detach.projectTasks.set("/projects/p1", [{id:a,title:"A"},{id:b,title:"B"}]);
    await detach.startEdit(b,{started_at:started,ended_at:ended});
    detach.$("mTask").value=detach.$("mTask").children.find(x=>x.textContent.includes("解除")).value;
    const detachment=(await detach.submitCurrent()).body;
    assert.deepEqual(detachment,{task_id:null});
    const removed=await patch(detachment);
    assert.equal(removed.task_id,null);
    assertSameTimes(removed);
    const stored=db.rows("time_entries").find(x=>x.id===original.id);
    assertSameTimes(stored);
    assert.equal(stored.task_id,null);
  });
});

describe("manual time-entry association", () => {
  for (const [name, test] of tests) it(name, test);
});
