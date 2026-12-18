import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createInlineRewindHost, parseEdit} from '../src/host.mjs';
import {planInlineRewind, rewindMarker} from '../src/inline.mjs';

const requestId='3b286485-8053-4339-b969-d7fca2c60dde';
const signal=new AbortController().signal;
const user=(id,text)=>({id,role:'user',content:[{type:'text',text}],source:{kind:'user',rpcId:id}});
function populate(session, onUser = () => {}, openLast = false) {
  const append=(type,data)=>session.append(type,data,{surfaceOp:'append'});
  for (const [turn,id,content] of [[1,'input-a','KEEP_A'],[2,'input-b','OLD_USER'],[3,'input-c','OLD_FOLLOWUP']]) {
    session.append('turn/start',{turn}); session.append('step/start',{turn,step:1});
    if (turn === 1) append('system/message',{turn,step:1,message:{id:'system',role:'system',content:[{type:'text',text:'SYSTEM'}],source:{kind:'system-prompt'}}});
    append('user/message',user(id,content));
    onUser(session,turn);
    append('assistant/message',{turn,step:1,stream:[],message:{id:'answer-'+turn,role:'assistant',content:[{type:'text',text:'ANSWER_'+turn}],source:{kind:'model',provider:'fake',model:'fake'}}});
    if (openLast && turn===3) break;
    session.append('step/end',{turn,step:1}); session.append('turn/end',{turn,reason:{stop:'end-turn'}});
  }
  return session;
}
function command(session, rewind, afterAdmit = () => {}) {
  const headSeq=session.snapshotEvents().at(-1).seq;
  session.append('command/run',{commandId:'edit-test',name:'dsh-rewind-edit',source:{kind:'user'}});
  const followups=[];
  const agent={session,inbox:{nextTurn:[],nextStep:[]},runMaintenance:job=>job(signal),followup(m){
    followups.push(m); this.inbox.nextTurn.push(m);
    session.append('agent/inbox/spliced',{target:'next-turn',start:0,inserted:[m]});
    queueMicrotask(()=>{
      const turn=4, step=1;
      session.append('turn/start',{turn});
      this.inbox.nextTurn.shift();
      session.append('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]});
      rewind.preStep({agent:this,turn,step,messages:[m]});
      session.append('step/start',{turn,step});
      rewind.beforeRequest({agent:this,turn,step,signal});
      session.append('user/message',m,{surfaceOp:'append'});
      afterAdmit(session);
      session.append('step/end',{turn,step});session.append('turn/end',{turn,reason:{stop:'end-turn'}});
    });
  }};
  return {agent,followups,commandId:'edit-test',signal,input:{messageId:'input-b',text:'EDITED_USER',headSeq,requestId}};
}
function inMemorySession() {
  const events=[];
  const nodes=[];
  return {header:{id:'same-session'},surface:{nodes},snapshotEvents:()=>events.slice(),append(type,data,options){
    const seq=events.length;
    const op=options?.surfaceOp;
    if (op==='append') nodes.push(seq);
    if (op?.op==='replace') nodes.splice(nodes.indexOf(op.startSeq),nodes.indexOf(op.endSeq)-nodes.indexOf(op.startSeq)+1,seq);
    events.push({type,seq,data,surfaceOp:op});
  }};
}

test('same-session edit replaces the active suffix and admits one ordinary user input',async()=>{
  const session=populate(inMemorySession());
  const rewind=createInlineRewindHost();
  const req=command(session,rewind);
  await rewind.editInSession(req);
  await rewind.editInSession(req);
  const marker=session.snapshotEvents().find(e=>rewindMarker(e));
  assert.deepEqual(rewindMarker(marker),{kind:'dsh-message-rewind-inline',fromTurn:2,throughTurn:3,requestId});
  assert.equal(req.followups.length,1);
  assert.equal(req.followups[0].content[0].text,'EDITED_USER');
  assert.equal(req.agent.session.header.id,'same-session');
  assert.throws(()=>planInlineRewind(session,'input-b'),/已不在/);
});

test('stale edits and pending input are refused before writing a marker',async()=>{
  const session=populate(inMemorySession());
  const rewind=createInlineRewindHost();
  const req=command(session,rewind);
  req.agent.inbox.nextTurn.push(user('pending','keep pending'));
  await assert.rejects(rewind.editInSession(req),/对话已变化/);
  req.agent.inbox.nextTurn.pop();
  session.append('model/selected',{});
  await assert.rejects(rewind.editInSession(req),/对话已变化/);
  assert.ok(!session.snapshotEvents().some(rewindMarker));
});

test('invalid or empty input is refused',()=>{
  for (const input of ['not json','null',JSON.stringify({text:' ',requestId,messageId:'input-b',headSeq:2})]) {
    assert.throws(()=>parseEdit(input),/无效/);
  }
});

test('metadata can arrive on either side of the command, but nothing else is silently accepted',async()=>{
  const session=populate(inMemorySession()), rewind=createInlineRewindHost();
  const headSeq=session.snapshotEvents().at(-1).seq;
  session.append('session/title',{title:'new title'});
  const req=command(session,rewind);
  req.input.headSeq=headSeq;
  session.append('feedback/record',{});
  await rewind.editInSession(req);
  assert.equal(req.followups.length,1);
  for(const type of ['user/message','turn/start','command/run','compaction/start','image/offload','unknown']){
    const s=populate(inMemorySession()), next=command(s,rewind);
    s.append(type,{});
    await assert.rejects(rewind.editInSession(next),/对话已变化/);
    assert.equal(next.followups.length,0);
  }
});

test('opening message remains editable after steering, but cannot hide the previous part of a turn',()=>{
  const session=populate(inMemorySession(),(s,t)=>{
    if(t===2)s.append('user/message',user('steer','more'),{surfaceOp:'append'});
  });
  const plan=planInlineRewind(session,'input-b');
  assert(plan.shadowed.includes(session.snapshotEvents().find(e=>e.data?.id==='steer').seq));
  assert.throws(()=>planInlineRewind(session,'steer'),/同轮/);
});

test('a compressed target cannot invalidate the summary',()=>{
  const s=populate(inMemorySession());
  const {shadowed}=planInlineRewind(s,'input-b');
  s.append('compaction/summary',{}, {surfaceOp:{op:'replace',startSeq:shadowed[0],endSeq:shadowed.at(-1)}});
  s.append('compaction/end',{});
  assert.throws(()=>planInlineRewind(s,'input-b'),/压缩/);
});

test('use only verified original attachments, and reject missing bytes before enqueueing',async()=>{
  const s=populate(inMemorySession()), image={type:'image',attachment:{attachmentId:'image'}},
    file={type:'file',attachment:{attachmentId:'file'}};
  const original=s.snapshotEvents().find(e=>e.data?.id==='input-b').data.content;
  original.unshift(image);
  original.push(file);
  const store={async readImage(ref){assert.equal(ref.attachmentId,'image');},
    async *readFileStream(){throw Error('missing');}};
  const rewind=createInlineRewindHost(()=>store),req=command(s,rewind);
  req.input.attachments=['injected'];
  await assert.rejects(rewind.editInSession(req),/原附件/);
  assert.equal(req.followups.length,0);
  store.readFileStream=async function*(ref){assert.equal(ref.attachmentId,'file');yield new Uint8Array([1]);};
  await rewind.editInSession(req);
  assert.deepEqual(req.followups[0].content,[image,{type:'text',text:'EDITED_USER'},file]);
  assert.equal(original[1].text,'OLD_USER');
});

function runningRequest() {
  const session=populate(inMemorySession(),undefined,true), rewind=createInlineRewindHost();
  const req=command(session,rewind);
  const cancelled=[];
  Object.assign(req.agent,{
    status:'running',
    cancel(cause,options){cancelled.push([cause,options]);},
    async whenIdle(){
      session.append('tool/result',{},{surfaceOp:'append'});
      session.append('step/end',{turn:3,step:1});
      session.append('turn/end',{turn:3});
      this.status='idle';
    },
  });
  return {session,rewind,req,cancelled};
}

test('stop is explicit, retains the inbox and replans after the final tool result',async()=>{
  const {session,rewind,req,cancelled}=runningRequest();
  await assert.rejects(rewind.editInSession(req),/对话已变化/);
  req.input.interrupt=true;
  req.input.messageId='missing';
  await assert.rejects(rewind.editInSession(req),/原始消息/);
  assert.equal(cancelled.length,0);
  req.input.messageId='input-b';
  await rewind.editInSession(req);
  assert.deepEqual(cancelled,[[{kind:'user'},{keepInbox:true}]]);
  const events=session.snapshotEvents();
  assert.equal(events.find(e=>rewindMarker(e)).surfaceOp.endSeq,events.find(e=>e.type==='tool/result').seq);
});

test('a new turn while stopping aborts the edit without a marker',async()=>{
  const {session,rewind,req}=runningRequest();
  req.input.interrupt=true;
  const finish=req.agent.whenIdle.bind(req.agent);
  req.agent.whenIdle=async()=>{await finish();session.append('turn/start',{turn:4});};
  await assert.rejects(rewind.editInSession(req),/对话已变化/);
  assert.equal(req.followups.length,0);
});

const sessionModule=process.env.DSH_SESSION_MODULE;
for (const type of ['tool-addition','tool-removal']) {
  test('replay after '+type+' keeps current tools, with or without a new request series',{skip:!sessionModule},async t=>{
    const url=pathToFileURL(sessionModule);
    const core=await import(url.href);
    if (core.Session?.create) return t.skip('requires split Session Store');
    const load=name=>import(new URL('../../'+name+'/lib/index.js',url));
    const {SessionStore,Session}=await load('dsh-session-store');
    const {ArraySessionData,SessionDataService}=await load('dsh-session-data');
    const {Context}=await load('cordis');
    const {projectToolUpdates}=await load('dsh-llm');
    const ctx=new Context();
    ctx.plugin(SessionDataService);
    ctx.plugin(SessionStore);
    await new Promise(resolve=>setImmediate(resolve));
    const create=(events=[],header)=>Session.fromData(
      new ArraySessionData(core.checkSessionLog('rewind-test',header,structuredClone(events),0,'snapshot'),ctx.sessionData),
      {mode:header?'restore':'create'});
    const tools=['a','b'].map(name=>({name,description:name,parameters:{type:'object'}}));
    const config={provider:'fake',model:'fake'};
    const current=type==='tool-addition'?tools:tools.slice(0,1);
    const initial=type==='tool-addition'?tools.slice(0,1):tools;
    const session=populate(create(),(s,turn)=>{
      if (turn>2) return;
      const header=s.append('request/header',{header:{config,tools:turn===1?initial:current},reason:turn===1?'initial':'change'});
      if(turn===2)s.append('developer/message',{turn,step:1,
        message:{id:'delta',role:'developer',source:{kind:'tool-registry'},content:[{type,toolName:'b'}]},
        ...(type==='tool-addition'?{headerSeq:header.seq}:{})},{surfaceOp:'append'});
    });
    const rewind=createInlineRewindHost();
    const generation=session.surface.contentGeneration;
    let interim;
    const req=command(session,rewind,s=>{
      interim=create(s.snapshotEvents(),s.header);
      s.append('request/header',{header:{config,tools:current},reason:'series'});
    });
    await rewind.editInSession(req);
    assert(session.surface.contentGeneration>generation);
    const reopened=create(session.snapshotEvents(),session.header);
    assert.equal(reopened.toolHistory().updates.length,0);
    for(const instance of [interim,reopened]) {
      for(const mode of [undefined,'addition-only','in-history']) {
        const view=projectToolUpdates(instance.deriveMessages(),current,mode,instance.toolHistory());
        assert.deepEqual(view.tools.map(tool=>tool.name),current.map(tool=>tool.name));
        assert.deepEqual(view.messages.flatMap(m=>m.content.map(b=>b.text)),['SYSTEM','KEEP_A','ANSWER_1','EDITED_USER']);
      }
    }
  });
}

test('installed DSH derives the same filtered context after reopening',{skip:!sessionModule},async()=>{
  const moduleUrl=pathToFileURL(sessionModule);
  const core=await import(moduleUrl.href);
  let create;
  if (typeof core.Session?.create === 'function') {
    create=(id,events,header)=>core.Session.create(id,events,header,0);
  } else {
    const {Session}=await import(new URL('../../dsh-session-store/lib/index.js',moduleUrl));
    const {ArraySessionData}=await import(new URL('../../dsh-session-data/lib/index.js',moduleUrl));
    create=(id,events,header)=>Session.fromData(
      new ArraySessionData(core.checkSessionLog(id,header,events,0,'snapshot')),
      {mode:header ? 'restore' : 'create'},
    );
  }
  const session=populate(create('inline-test-session'));
  const rewind=createInlineRewindHost();
  const req=command(session,rewind);
  await rewind.editInSession(req);
  const marker=session.snapshotEvents().find(e=>rewindMarker(e));
  assert.equal(session.deriveEventMessage(marker),null);
  const reopened=create(session.header.id,JSON.parse(JSON.stringify(session.snapshotEvents())),session.header);
  for (const instance of [session,reopened]) {
    assert.equal(instance.header.id,'inline-test-session');
    assert.deepEqual(instance.deriveMessages().flatMap(m=>m.content.map(b=>b.text)),['SYSTEM','KEEP_A','ANSWER_1','EDITED_USER']);
  }
});
