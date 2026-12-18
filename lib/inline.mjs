export const rewindSource = 'dsh-message-rewind-inline';

/** A tagged, content-free replacement is not itself a model message. */
export function rewindMarker(event) {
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
export function planInlineRewind(session, messageId, {allowOpen = false} = {}) {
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

export function canResend(content) {
  return content.every(block => block.type === 'text' ||
    ((block.type === 'image' || block.type === 'file') && !!block.attachment?.attachmentId));
}

// Only accept text from the client. Attachment identities belong to the
// author's stored message, never to user-supplied command arguments.
export function editedContent(original, text) {
  if (!canResend(original)) throw new Error('这条消息包含暂不支持重发的内容。');
  const blocks = original.filter(b => b.type !== 'text');
  const first = original.findIndex(b => b.type === 'text');
  blocks.splice(first < 0 ? blocks.length : first, 0, {type:'text', text});
  return blocks;
}
