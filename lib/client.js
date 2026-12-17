window.__ModuleLoader__.load({id:'dsh-message-rewind',factory:require=>{
/** Enter submits; Shift+Enter and input-method confirmation remain native editing actions. */
function isSendKey(event) {
  return event.key === 'Enter' && !event.shiftKey && !event.isComposing
    && !event.nativeEvent?.isComposing && event.keyCode !== 229
    && event.nativeEvent?.keyCode !== 229;
}

/** Prepare the built-in user content factory without losing non-text blocks. */
function prepareContent(data) {
  const text = data.content.filter(b => b.type === 'text').map(b => b.text).join('');
  const attachments = data.content.flatMap(b => b.type === 'image' && b.attachment
    ? [{type:'image', image:{attachment:b.attachment}}]
    : b.type === 'file' && b.attachment ? [{type:'file', file:b.attachment}] : []);
  return {text, attachments, extraBlocks:data.content.filter(b => !['text','image','file'].includes(b.type)),
    ...(data.referenceLabels ? {referenceLabels:data.referenceLabels} : {})};
}

const rewindSource = 'dsh-message-rewind-inline';

/** A tagged, content-free replacement is not itself a model message. */
function rewindMarker(event) {
  const message = event?.data?.message;
  const source = message?.source;
  if (event?.type !== 'developer/message' || event.surfaceOp?.op !== 'replace' ||
      source?.kind !== rewindSource || message.content?.length !== 0 ||
      !Number.isSafeInteger(source.fromTurn) || !Number.isSafeInteger(source.throughTurn) ||
      source.fromTurn < 0 || source.throughTurn < source.fromTurn) return;
  return source;
}

function planInlineRewind(session, messageId) {
  const events = session.snapshotEvents();
  const nodes = [...session.surface.nodes];
  const target = events.find(e => e.type === 'user/message' && e.data.id === messageId);
  const index = target ? nodes.indexOf(target.seq) : -1;
  if (index <= 0 || target.surfaceOp !== 'append' || target.data.source.kind !== 'user') {
    throw new Error('这条消息已不在当前对话分支，无法编辑。');
  }
  const start = events.slice(0, target.seq).findLast(e => e.type === 'turn/start');
  const end = events.slice(target.seq).find(e => e.type === 'turn/end' || e.type === 'turn/start');
  const last = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
  if (!start || end?.type !== 'turn/end' || end.data.turn !== start.data.turn || last?.type !== 'turn/end') {
    throw new Error('请等待这一轮对话结束后再编辑。');
  }
  const direct = events.slice(start.seq, end.seq).filter(e => e.type === 'user/message' && e.data.source.kind === 'user');
  if (direct.length !== 1 || direct[0] !== target || !target.data.content.every(b => b.type === 'text')) {
    throw new Error('只能编辑单条纯文本用户消息。');
  }
  const claimed = events.slice(start.seq, target.seq).find(e =>
    e.type === 'agent/inbox/spliced' && e.data.target === 'next-turn' && e.data.removedCount > 0);
  const alreadyAnswered = events.slice(start.seq, target.seq).some(e =>
    e.type === 'assistant/message' || e.type === 'tool/result' ||
    (e.type === 'agent/inbox/spliced' && e.data.target === 'next-step' && e.data.removedCount > 0));
  if (alreadyAnswered || (!claimed && events.slice(start.seq, target.seq).some(e => e.type === 'request/context'))) {
    throw new Error('暂不支持编辑同轮中途追加的消息。');
  }
  const shadowed = nodes.slice(index);
  // DSH regenerates request configuration, but replacing active tool-registry
  // changes alone might desynchronize the surviving model request series.
  if (shadowed.some(seq => {
    const e = events[seq];
    return e?.type === 'developer/message' && e.data.message.content.some(b =>
      b.type === 'tool-addition' || b.type === 'tool-removal');
  })) throw new Error('旧分支包含工具配置变更，当前不能安全撤回。');
  return { shadowed, fromTurn:start.data.turn, throughTurn:last.data.turn, surface:nodes };
}


const name = 'message-rewind-client';
const inject = ['slots', 'sessions', 'remote', 'remote.commands'];

/** Attach a user-message renderer through the public keyed Slot. */
function apply(ctx) {
  if (typeof ctx.sessions?.binding !== 'function' || typeof ctx.remote.commands?.execute !== 'function') return;
  const {createElement:h, useState, useRef, useCallback, useMemo, useSyncExternalStore} = require('react');
  const emptyEntries = {entries: []};
  const emptySource = {subscribe: () => () => {}, getSnapshot: () => emptyEntries};
  const isSource = source => typeof source?.subscribe === 'function' && typeof source?.getSnapshot === 'function';
  const useSource = source => useSyncExternalStore(
    useCallback(listener => source.subscribe(listener), [source]),
    useCallback(() => source.getSnapshot(), [source]),
  );
  function InlineHistory({sessionId}) {
    const source = ctx.sessions.binding(sessionId)?.eventSource;
    return isSource(source) && Array.isArray(source.getSnapshot()?.entries) ? h(InlineHistoryStyle,{source,sessionId}) : null;
  }
  function InlineHistoryStyle({source,sessionId}) {
    const {entries} = useSource(source);
    const css = useMemo(() => {
      const ranges = entries.flatMap(entry => {
        const receipt = entry.type==='event' && rewindMarker(entry.event);
        return receipt ? [receipt] : [];
      });
      const turns = new Set();
      for (const entry of entries) {
        if (entry.type !== 'event' || entry.event.type !== 'turn/start') continue;
        const turn = entry.event.data.turn;
        if (Number.isSafeInteger(turn) && ranges.some(r => turn >= r.fromTurn && turn <= r.throughTurn)) turns.add(turn);
      }
      const scope = '[data-conversation-session="'+CSS.escape(String(sessionId))+'"] ';
      const hidden = [];
      for (const turn of turns) {
        hidden.push(`[data-chat-flow-key][data-chat-turn="${turn}"]`,
          `nav button[data-index]:is([aria-label="跳转到第 ${turn} 轮"],[aria-label="加载并跳转到第 ${turn} 轮"],[aria-label="Jump to turn ${turn}"],[aria-label="Load and jump to turn ${turn}"])`);
      }
      for (const entry of entries) {
        const event = entry.type === 'event' && entry.event;
        if (event?.type === 'command/run' && event.data.name === 'dsh-rewind-edit' && typeof event.data.commandId === 'string') {
          hidden.push(`[data-chat-flow-key="7:command${CSS.escape(event.data.commandId)}"]`);
        }
      }
      return hidden.map(selector => scope+selector+'{display:none!important}').join('');
    }, [entries,sessionId]);
    return h('style',{'data-dsh-inline-rewind':sessionId},css);
  }
  function UserMessage(props) {
    const {node,sessionId,loadImage,renderFactorySlot,renderSlotChain} = props;
    const data=node.data, prepared=prepareContent(data);
    const [editing,setEditing]=useState(false), [text,setText]=useState(prepared.text);
    const [busy,setBusy]=useState(false), [error,setError]=useState(''), [copied,setCopied]=useState(false);
    const locked=useRef(false), request=useRef(null);
    const binding=ctx.sessions.binding(sessionId);
    const ready=isSource(binding?.session) && isSource(binding?.eventSource);
    const snapshot=useSource(ready ? binding.session : emptySource);
    const unsupported=data.content.some(b=>b.type!=='text');
    const unavailable=!ready || unsupported || snapshot.running || snapshot.subagent !== null;
    const hint=!ready?'当前会话不支持原位编辑':unsupported?'此版本暂不支持编辑含附件的消息':snapshot.running?'停止生成后可编辑':'编辑并重新发送';
    async function submit() {
      if(locked.current || !text.trim()) return;
      locked.current=true;setBusy(true);setError('');
      try {
        if (binding.session.getSnapshot().running) throw new Error('请先停止生成。');
        if (!document.querySelector('[data-dsh-inline-rewind="'+CSS.escape(String(sessionId))+'"]')) {
          throw new Error('当前对话界面未加载原地编辑支持。');
        }
        const head=binding.eventSource.getSnapshot().entries.findLast(e=>e.type==='event')?.event.seq;
        if (!Number.isSafeInteger(head)) throw new Error('无法核对当前对话记录，请稍后重试。');
        if (request.current?.text !== text) request.current={text,requestId:crypto.randomUUID()};
        const payload=JSON.stringify({...request.current,messageId:data.messageId,headSeq:head});
        const reply=await ctx.remote.commands.execute(sessionId,'/dsh-rewind-edit '+payload,[]);
        if (!reply.ok) throw new Error(reply.error.message);
        if (reply.value?.result?.kind !== 'success') throw new Error(reply.value?.result?.text || '原地编辑未确认，请稍后重试。');
        setEditing(false);
      } catch(e) {setError(e instanceof Error?e.message:String(e));}
      finally {locked.current=false;setBusy(false);}
    }
    const icon=(path)=>h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.6,'aria-hidden':true},h('path',{d:path}));
    const button=(label,action,child,disabled=false)=>h('button',{type:'button',className:'dsh-rw-icon',title:label,'aria-label':label,onClick:action,disabled},child);
    const clock=new Date(data.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
    return h('div',{className:'dsh-rw-row','data-rewind-message':data.messageId},
      h('style',null,STYLES),
      renderSlotChain?.('conversation.chat.user.before',{source:data.source,kind:node.kind},{fallback:null}),
      editing ? h('div',{className:'dsh-rw-editor',title:'编辑重发只回退对话上下文，工作区文件保持当前状态。'},
        h('textarea',{'aria-label':'编辑消息',autoFocus:true,value:text,disabled:busy,onChange:e=>setText(e.target.value),onKeyDown:e=>{if(e.key==='Escape'&&!busy){setEditing(false);setError('');} if(isSendKey(e)){e.preventDefault();if(!e.repeat)submit();}}}),
        error&&h('div',{role:'alert',className:'dsh-rw-error'},error),
        h('div',{className:'dsh-rw-buttons'},
          h('button',{type:'button',disabled:busy,onClick:()=>{setEditing(false);setError('');}},'取消'),
          h('button',{type:'button',className:'dsh-rw-send',disabled:busy||!text.trim(),onClick:submit},busy?'发送中…':'发送')))
      : renderFactorySlot('conversation.chat.user.content',{content:prepared,loadImage,facts:{sessionLabels:data.referenceLabels??[],skillNames:data.skillNames??[]},interactive:true}),
      !editing&&h('div',{className:'dsh-rw-actions'},
        h('span',{className:'dsh-rw-clock'},clock),
        button(copied?'已复制':'复制',async()=>{try{await navigator.clipboard.writeText(prepared.text);setCopied(true);}catch{setError('复制失败。');}},icon(copied?'M5 12l4 4L19 6':'M8 8h12v12H8z M4 16V4h12')),
        button(hint,()=>{request.current=null;setText(prepared.text);setError('');setEditing(true);},icon('M14 5l5 5 M4 20l4-1L20 7a2.1 2.1 0 0 0-3-3L5 16z'),unavailable)),
      !editing&&error&&h('span',{role:'alert',className:'dsh-rw-error'},error));
  }
  ctx.slots.inject('conversation.session.header.utilities',()=>ctx.slots.register({
    name:'conversation.session.header.utilities',id:'dsh-message-rewind-history',
  },InlineHistory));
  ctx.slots.inject('conversation.chat.node',()=>ctx.slots.register({
    name:'conversation.chat.node',key:'user',priority:-50,
  },UserMessage));
}

const STYLES=`
.dsh-rw-row{display:flex;flex-direction:column;align-items:flex-end;gap:6px;min-width:0}
.dsh-rw-actions{display:flex;align-items:center;gap:5px;color:var(--dsw-alias-label-tertiary,#8b8b8b);font-size:12px}
.dsh-rw-clock{margin-right:4px}.dsh-rw-icon{display:inline-flex;align-items:center;justify-content:center;width:25px;height:25px;padding:4px;border:0;border-radius:6px;background:transparent;color:inherit;cursor:pointer}
.dsh-rw-icon:hover{background:var(--dsw-alias-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#333)}
.dsh-rw-icon:disabled{opacity:.35;cursor:default}.dsh-rw-icon:focus-visible{outline:2px solid #6b9cff;outline-offset:2px}
.dsh-rw-editor{box-sizing:border-box;width:100%;max-width:748px;min-height:100px;border:0;border-radius:20px;padding:10px 12px 12px;background:#f4f4f4;color:#303030}
.dsh-rw-editor textarea{display:block;box-sizing:border-box;width:100%;min-height:44px;max-height:380px;resize:none;border:0;padding:0;background:transparent;color:inherit;font:inherit;font-size:14px;line-height:1.6;outline:none}
.dsh-rw-buttons{display:flex;justify-content:flex-end;gap:6px;margin-top:6px}
.dsh-rw-buttons button{display:inline-flex;align-items:center;justify-content:center;min-height:28px;padding:3px 10px;border:1px solid #e9e9e9;border-radius:10px;background:#fff;color:#303030;cursor:pointer;font:inherit;font-size:13px;line-height:20px}
.dsh-rw-buttons button:hover{background:#fafafa}.dsh-rw-buttons button:focus-visible{outline:2px solid #6b9cff;outline-offset:2px}
.dsh-rw-buttons .dsh-rw-send{background:#202123;border-color:#202123;color:#fff}.dsh-rw-buttons .dsh-rw-send:hover{background:#353638}.dsh-rw-buttons button:disabled{opacity:.5;cursor:default}
@media(prefers-color-scheme:dark){.dsh-rw-editor{background:#303134;color:#ececec}.dsh-rw-buttons button{background:#404145;border-color:#494a4d;color:#ececec}.dsh-rw-buttons button:hover{background:#4b4c50}.dsh-rw-buttons .dsh-rw-send{background:#ececec;border-color:#ececec;color:#202123}.dsh-rw-buttons .dsh-rw-send:hover{background:#fff}}
.dsh-rw-error{font-size:12px;color:#c53a3a;margin-top:6px}
`;

return {name,inject,apply};
}});
