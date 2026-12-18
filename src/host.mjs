import {randomUUID} from 'node:crypto';
import {editedContent, planInlineRewind, rewindMarker, rewindSource} from './inline.mjs';

export const commandName = 'dsh-rewind-edit';

export function parseEdit(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { throw new Error('无效的编辑请求。'); }
  if (typeof input?.text !== 'string' || !input.text.trim() ||
      typeof input.messageId !== 'string' || !input.messageId ||
      typeof input.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.requestId) ||
      !Number.isSafeInteger(input.headSeq) || input.headSeq < 0 ||
      (input.interrupt !== undefined && typeof input.interrupt !== 'boolean')) throw new Error('无效的编辑请求。');
  return input;
}

const metadata = new Set(['session/title','session/title-llm-request','feedback/message-put',
  'feedback/message-delete','feedback/record','session-log-deepseek/delivery-accepted','subagent/catalog']);

// An edit is bound to the log the user saw when they opened the editor.
// The same running turn may finish or emit tool results during cancellation.
function checkHead(events, input, commandId, agent) {
  const changed = () => { throw new Error('对话已变化或还有待发送消息，请稍后重新编辑。'); };
  if (events[input.headSeq]?.seq !== input.headSeq || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) changed();
  const anchor = events.slice(0,input.headSeq+1).findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
  let finishing = input.interrupt === true && anchor?.type === 'turn/start';
  let commandSeen = false;
  for (const e of events.slice(input.headSeq+1)) {
    if (e.type === 'command/run' && e.data.commandId === commandId && e.data.name === commandName && !commandSeen) {
      commandSeen = true;
      continue;
    }
    if (!e.surfaceOp && metadata.has(e.type)) continue;
    if (!finishing || e.type === 'turn/start' || e.type === 'command/run' || e.type === 'agent/inbox/spliced' ||
        e.type === 'user/message' && e.data.source?.kind === 'user' || rewindMarker(e)) changed();
    if (e.type === 'turn/end') finishing = false;
  }
  if (!commandSeen || (agent.status === 'running' && !finishing)) changed();
}

async function verifyAttachments(content, store, signal) {
  for (const block of content) {
    if (block.type === 'text') continue;
    try {
      if (block.type === 'image') await store.readImage(block.attachment, signal);
      else {
        // Consume the provider's integrity-checked stream without buffering a file.
        for await (const _chunk of store.readFileStream(block.attachment, signal)) signal.throwIfAborted();
      }
    } catch {
      signal.throwIfAborted();
      throw new Error('原附件已失效或无法读取，未执行撤回。');
    }
  }
}

async function stopRunning(agent, signal) {
  if (typeof agent.cancel !== 'function' || typeof agent.whenIdle !== 'function') {
    throw new Error('请先手动停止生成，再编辑消息。');
  }
  signal.throwIfAborted();
  agent.cancel({kind:'user'}, {keepInbox:true});
  let timer;
  try {
    await Promise.race([agent.whenIdle(), new Promise((_,reject) => {
      timer = setTimeout(() => reject(new Error('等待停止生成超时，未执行撤回。')), 15000);
    })]);
  } finally { clearTimeout(timer); }
  signal.throwIfAborted();
}

export function createInlineRewindHost(attachments) {
  const preparing = new WeakSet();
  const pending = new WeakMap();
  const settle = (session, job, error) => {
    pending.delete(session);
    job.completion.resolve(error);
  };
  function preStep({agent, turn, step, messages}) {
    const job = pending.get(agent.session);
    if (job && turn === job.plan.throughTurn + 1 && step === 1) {
      job.claimed = messages.some(message => message.id === job.message.id);
    }
  }
  function beforeRequest({agent, turn, step, signal}) {
    const session = agent.session;
    const job = pending.get(session);
    if (!job || turn !== job.plan.throughTurn + 1 || step !== 1) return;
    try {
      signal.throwIfAborted();
      if (!job.claimed) throw new Error('编辑后的消息未进入当前轮次，未执行撤回。');
      const nodes = session.surface.nodes;
      const start = nodes.indexOf(job.plan.shadowed[0]);
      const sameSurface = nodes.length === job.plan.surface.length && nodes.every((seq, i) => seq === job.plan.surface[i]);
      if (start < 0 || !sameSurface) throw new Error('准备发送期间上下文已变化，未执行撤回。');
      // The on-disk format requires this content-free event to belong to an open step.
      session.append('developer/message', {
        turn, step, message: {id:randomUUID(), role:'developer', content:[], source:{kind:rewindSource,
          fromTurn:job.plan.fromTurn, throughTurn:job.plan.throughTurn, requestId:job.requestId}},
      }, {surfaceOp:{op:'replace',startSeq:job.plan.shadowed[0],endSeq:job.plan.shadowed.at(-1)},sourceEventSeqs:job.plan.shadowed});
      settle(session,job);
    } catch (error) {
      settle(session,job,error);
      throw error;
    }
  }
  function observe(session, event) {
    const job = pending.get(session);
    if (job && event.type === 'turn/end' && event.data.turn >= job.plan.throughTurn + 1) {
      settle(session,job,new Error('未能启动编辑后的消息，原对话未回退。'));
    }
  }
  function discarded({agent,message}) {
    const job = pending.get(agent.session);
    if (job?.message.id === message.id) settle(agent.session,job,new Error('已取消编辑重发，原对话未回退。'));
  }
  async function editInSession({agent, commandId, input, signal}) {
    const session = agent.session;
    if (session.header.origin === 'subagent' || session.header.delegationDepth > 0) {
      throw new Error('子会话不支持原地编辑。');
    }
    if (typeof agent.runMaintenance !== 'function' || typeof session.snapshotEvents !== 'function' ||
        typeof agent.followup !== 'function' || !Array.isArray(session.surface?.nodes)) {
      throw new Error('当前版本的 DSH 不支持原地编辑。');
    }
    if (preparing.has(session) || pending.has(session)) throw new Error('正在处理另一条编辑请求。');
    preparing.add(session);
    let completion;
    try {
      signal.throwIfAborted();
      const events = session.snapshotEvents();
      if (events.some(e => rewindMarker(e)?.requestId === input.requestId)) return;
      checkHead(events, input, commandId, agent);
      const initial = planInlineRewind(session, input.messageId, {allowOpen:input.interrupt === true});
      const content = editedContent(initial.target.data.content, input.text);
      if (content.length > 1) {
        await verifyAttachments(content, attachments?.(), signal);
        checkHead(session.snapshotEvents(), input, commandId, agent);
      }
      if (agent.status === 'running') await stopRunning(agent, signal);
      await agent.runMaintenance(async maintenanceSignal => {
        signal.throwIfAborted();
        maintenanceSignal.throwIfAborted();
        checkHead(session.snapshotEvents(), input, commandId, agent);
        const plan = planInlineRewind(session, input.messageId);
        if (initial.target.seq !== plan.target.seq || plan.throughTurn !== initial.throughTurn) {
          throw new Error('目标轮次已变化，请重新编辑。');
        }
        const message = {id:randomUUID(), role:'user', content, source:{kind:'user',rpcId:input.requestId}};
        completion = Promise.withResolvers();
        const job = {plan,message,requestId:input.requestId,completion,claimed:false};
        pending.set(session,job);
        try { agent.followup(message); } catch (error) { settle(session,job,error); }
      });
    } finally { preparing.delete(session); }
    if (completion) {
      const error = await completion.promise;
      if (error) throw error;
    }
  }
  return {editInSession,preStep,beforeRequest,observe,discarded};
}
