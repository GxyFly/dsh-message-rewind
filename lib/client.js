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

// Only the live context is replaceable. A tool change is part of that suffix:
// DSH starts a new request series when replace advances contentGeneration.
function planInlineRewind(session, messageId, {allowOpen = false} = {}) {
  const events = session.snapshotEvents();
  const nodes = [...session.surface.nodes];
  const target = events.find(e => e.type === 'user/message' && e.data.id === messageId);
  const index = target ? nodes.indexOf(target.seq) : -1;
  if (!target || target.surfaceOp !== 'append' || target.data.source?.kind !== 'user') {
    throw new Error('只能编辑用户发送的原始消息。');
  }
  if (index < 0) {
    if (events.some(e => e.seq > target.seq && e.type === 'compaction/end') &&
        !events.some(e => rewindMarker(e) && e.sourceEventSeqs?.includes(target.seq))) {
      throw new Error('这条消息已退出有效上下文，可能已被压缩。请编辑压缩后仍保留的消息。');
    }
    throw new Error('这条消息已不在当前对话分支，无法编辑。');
  }
  const start = events.slice(0, target.seq).findLast(e => e.type === 'turn/start');
  const end = events.slice(target.seq).find(e => e.type === 'turn/end' || e.type === 'turn/start');
  const last = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
  if (!start || (end && (end.type !== 'turn/end' || end.data.turn !== start.data.turn)) ||
      (!allowOpen && (!end || last?.type !== 'turn/end'))) {
    throw new Error('请等待这一轮对话结束后再编辑。');
  }
  // UI hiding is turn-scoped. Editing an opening prompt also withdraws any
  // later steering in that turn. Never hide surviving messages before it.
  const claimed = events.slice(start.seq, target.seq).find(e =>
    e.type === 'agent/inbox/spliced' && e.data.target === 'next-turn' && e.data.removedCount > 0);
  const alreadyAnswered = events.slice(start.seq, target.seq).some(e =>
    (e.type === 'user/message' && e.data.source?.kind === 'user') ||
    e.type === 'assistant/message' || e.type === 'tool/result' ||
    (e.type === 'agent/inbox/spliced' && e.data.target === 'next-step' && e.data.removedCount > 0));
  if (alreadyAnswered || (!claimed && events.slice(start.seq, target.seq).some(e => e.type === 'request/context'))) {
    throw new Error('暂不支持编辑同轮中途追加的消息。');
  }
  return { target, shadowed:nodes.slice(index), fromTurn:start.data.turn, throughTurn:last.data.turn, surface:nodes };
}

function canResend(content) {
  return content.every(block => block.type === 'text' ||
    ((block.type === 'image' || block.type === 'file') && !!block.attachment?.attachmentId));
}

// Only accept text from the client. Attachment identities belong to the
// author's stored message, never to user-supplied command arguments.
function editedContent(original, text) {
  if (!canResend(original)) throw new Error('这条消息包含暂不支持重发的内容。');
  const blocks = original.filter(b => b.type !== 'text');
  const first = original.findIndex(b => b.type === 'text');
  blocks.splice(first < 0 ? blocks.length : first, 0, {type:'text', text});
  return blocks;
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
        if (rewindMarker(event) && typeof event.data.message.id === 'string') {
          hidden.push(`[data-chat-flow-key="17:developer-message${CSS.escape(event.data.message.id)}"]`);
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
    const locked=useRef(false), request=useRef(null), anchor=useRef(null);
    const binding=ctx.sessions.binding(sessionId);
    const ready=isSource(binding?.session) && isSource(binding?.eventSource);
    const snapshot=useSource(ready ? binding.session : emptySource);
    const unsupported=!canResend(data.content);
    const unavailable=!ready || unsupported || snapshot.subagent != null;
    const hint=!ready?'当前会话不支持原位编辑':unsupported?'此消息包含暂不支持重发的内容':
      snapshot.subagent != null?'子会话不支持原地编辑':'编辑并重新发送';
    function beginEdit() {
      const headSeq=binding.eventSource.getSnapshot().entries.findLast(e=>e.type==='event')?.event.seq;
      if (!Number.isSafeInteger(headSeq)) {setError('无法核对当前对话记录，请稍后重试。');return;}
      anchor.current={headSeq, interrupt:!!snapshot.running};
      request.current=null;setText(prepared.text);setError('');setEditing(true);
    }
    async function submit() {
      if(locked.current || !text.trim()) return;
      locked.current=true;setBusy(true);setError('');
      try {
        if (binding.session.getSnapshot().running && !anchor.current?.interrupt) throw new Error('对话已开始新任务，请重新编辑。');
        if (!document.querySelector('[data-dsh-inline-rewind="'+CSS.escape(String(sessionId))+'"]')) {
          throw new Error('当前对话界面未加载原地编辑支持。');
        }
        if (request.current?.text !== text) request.current={text,requestId:crypto.randomUUID()};
        const payload=JSON.stringify({...request.current,...anchor.current,messageId:data.messageId});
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
        prepared.attachments.length>0 && h('div',{className:'dsh-rw-note'},'将保留原消息的 '+prepared.attachments.length+' 个附件'),
        snapshot.running && h('div',{className:'dsh-rw-note'},'发送时将停止当前生成，已修改的文件会保留。'),
        error&&h('div',{role:'alert',className:'dsh-rw-error'},error),
        h('div',{className:'dsh-rw-buttons'},
          h('button',{type:'button',disabled:busy,onClick:()=>{setEditing(false);setError('');}},'取消'),
          h('button',{type:'button',className:'dsh-rw-send',disabled:busy||!text.trim(),onClick:submit},busy?'发送中…':snapshot.running?'停止并发送':'发送')))
      : renderFactorySlot('conversation.chat.user.content',{content:prepared,loadImage,facts:{sessionLabels:data.referenceLabels??[],skillNames:data.skillNames??[]},interactive:true}),
      !editing&&h('div',{className:'dsh-rw-actions'},
        h('span',{className:'dsh-rw-clock'},clock),
        button(copied?'已复制':'复制',async()=>{try{await navigator.clipboard.writeText(prepared.text);setCopied(true);}catch{setError('复制失败。');}},icon(copied?'M5 12l4 4L19 6':'M8 8h12v12H8z M4 16V4h12')),
        button(hint,beginEdit,icon('M14 5l5 5 M4 20l4-1L20 7a2.1 2.1 0 0 0-3-3L5 16z'),unavailable)),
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
.dsh-rw-note{font-size:12px;opacity:.72;margin-top:6px}
`;

return {name,inject,apply};
}});
