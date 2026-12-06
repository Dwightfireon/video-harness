/* OpenAI 兼容的 JSON / SSE 响应。只在完整结束后交付工具调用，不执行半截参数。 */
// Incremental equivalent of /(?:^|\n)data:\s*\[DONE\]\r?\n(?:\r?\n|$)/.
// Keep only matching state, not the growing response or an unbounded partial
// line. Whitespace, CRLF and the marker may all straddle transport chunks.
function doneScanner() {
  let state = 'ignore', index = 0, lineStart = true;
  return chunk => {
    for (let offset = 0; offset < chunk.length; offset++) {
      // Ordinary JSON event payloads cannot contain the anchored marker.
      // Skip their remainder in native code instead of visiting every byte.
      if (state === 'ignore' && !lineStart) {
        const newline = chunk.indexOf('\n', offset);
        if (newline < 0) return false;
        offset = newline; lineStart = true;
        continue;
      }
      const char = chunk[offset];
      if ((state === 'end' || state === 'end-cr') && char === '\n') return true;
      if (lineStart && char === 'd') { state = 'prefix'; index = 1; }
      else if (state === 'prefix') {
        if (char !== 'data:'[index++]) state = 'ignore';
        else if (index === 5) state = 'space';
      } else if (state === 'space') {
        if (char === '[') { state = 'marker'; index = 1; }
        else if (!/\s/.test(char)) state = 'ignore';
      } else if (state === 'marker') {
        if (char !== '[DONE]'[index++]) state = 'ignore';
        else if (index === 6) state = 'newline';
      } else if (state === 'newline') {
        state = char === '\r' ? 'cr' : char === '\n' ? 'end' : 'ignore';
      } else if (state === 'cr') state = char === '\n' ? 'end' : 'ignore';
      else if (state === 'end') state = char === '\r' ? 'end-cr' : 'ignore';
      else state = 'ignore';
      lineStart = char === '\n';
    }
    // The old matcher accepts the first newline if it ends the received text;
    // don't wait for server EOF (some gateways leave completed streams open).
    return state === 'end';
  };
}
export async function readResponseText(response, { signal, onChunk = () => {}, limit = 32 * 1024 * 1024 } = {}) {
  if (!response.body) return '';
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const scanDone = /text\/event-stream/i.test(response.headers.get('content-type') || '') ? doneScanner() : null;
  let text = '', bytes = 0, rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const abort = () => { rejectAbort(signal.reason); reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    while (true) {
      const { value, done } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      bytes += value.byteLength; onChunk(value.byteLength);
      if (bytes > limit) { await reader.cancel(); throw Object.assign(new Error('响应超过允许大小'), { code: 'VH_RESPONSE_TOO_LARGE' }); }
      const chunk = decoder.decode(value, { stream: true });
      text += chunk;
      if (scanDone?.(chunk)) {
        await reader.cancel(); break;
      }
    }
    return text + decoder.decode();
  } finally { signal?.removeEventListener('abort', abort); reader.releaseLock(); }
}

/* 仅白名单诊断元数据跨越边界；不保存流、半截工具参数或上游原始异常。 */
export class ResponseParseError extends Error {
  constructor(code, { finishReason = null, toolCount = 0, streamComplete = false } = {}) {
    super(({ output_truncated: '工具调用被输出上限截断', incomplete_stream: '流式响应未完整结束',
      invalid_tool_arguments: '工具参数格式无效', missing_tool_identity: '工具调用缺少身份或名称',
      malformed_sse: '流式事件格式无效' })[code] || '响应格式无效');
    this.name = 'ResponseParseError';
    this.code = code;
    this.finishReason = ['length', 'stop', 'tool_calls'].includes(finishReason) ? finishReason : null;
    this.toolCount = Math.max(0, Math.min(100, toolCount));
    this.streamComplete = !!streamComplete;
  }
}

export function parseChatSSE(text) {
  const contentParts = [], reasoningParts = [];
  let finish = null, usage, sawChoice = false, done = false;
  const calls = new Map();
  const len = text.length;
  let pos = 0;

  const processEvent = data => {
    if (!data) return false;
    if (data === '[DONE]' || data.trim() === '[DONE]') { done = true; return true; }
    let part;
    try { part = JSON.parse(data); }
    catch { throw new ResponseParseError('malformed_sse', { finishReason: finish, toolCount: calls.size, streamComplete: done }); }
    if (part.error) throw Object.assign(new Error('流式接口返回错误'), { apiError: part.error });
    if (part.usage) usage = part.usage;
    const choices = part.choices;
    if (!choices || !choices.length) return false;
    const choice = choices[0]?.index === 0 ? choices[0] : (choices.find(c => c.index === 0) || choices[0]);
    if (!choice) return false;
    sawChoice = true;
    const delta = choice.delta;
    if (delta) {
      if (typeof delta.content === 'string' && delta.content.length) contentParts.push(delta.content);
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) reasoningParts.push(delta.reasoning_content);
      const tcs = delta.tool_calls;
      if (tcs) {
        for (let k = 0; k < tcs.length; k++) {
          const fragment = tcs[k];
          if (!Number.isInteger(fragment.index) || fragment.index < 0) {
            throw new ResponseParseError('missing_tool_identity', { finishReason: finish, toolCount: calls.size, streamComplete: done });
          }
          let call = calls.get(fragment.index);
          if (!call) {
            call = { idParts: [], nameParts: [], argParts: [] };
            calls.set(fragment.index, call);
          }
          if (fragment.id) call.idParts.push(fragment.id);
          const fn = fragment.function;
          if (fn) {
            if (fn.name) call.nameParts.push(fn.name);
            if (fn.arguments) call.argParts.push(fn.arguments);
          }
        }
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason;
    return false;
  };

  let singleData = null;
  let multiData = null;
  while (pos <= len) {
    const nl = pos < len ? text.indexOf('\n', pos) : -1;
    const lineEndRaw = nl < 0 ? len : nl;
    const lineEnd = lineEndRaw > pos && text.charCodeAt(lineEndRaw - 1) === 13 ? lineEndRaw - 1 : lineEndRaw;
    if (lineEnd === pos) {
      // Blank line terminates current SSE event.
      if (multiData !== null) {
        const joined = multiData.join('\n');
        multiData = null; singleData = null;
        if (processEvent(joined)) break;
      } else if (singleData !== null) {
        const d = singleData; singleData = null;
        if (processEvent(d)) break;
      }
    } else if (lineEnd - pos >= 5 && text.charCodeAt(pos) === 100 && text.startsWith('data:', pos)) {
      let start = pos + 5;
      while (start < lineEnd) {
        const ch = text.charCodeAt(start);
        if (ch === 32 || ch === 9 || ch === 11 || ch === 12 || ch === 13) start++;
        else if (ch >= 160 && /\s/.test(text[start])) start++;
        else break;
      }
      const value = text.slice(start, lineEnd);
      if (multiData !== null) multiData.push(value);
      else if (singleData !== null) { multiData = [singleData, value]; singleData = null; }
      else singleData = value;
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  if (!done) {
    if (multiData !== null) processEvent(multiData.join('\n'));
    else if (singleData !== null) processEvent(singleData);
  }

  if (!sawChoice || (!done && !finish)) throw new ResponseParseError('incomplete_stream', { finishReason: finish, toolCount: calls.size, streamComplete: done });
  const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => ({
    id: c.idParts.join(''),
    type: 'function',
    function: { name: c.nameParts.join(''), arguments: c.argParts.join('') },
  }));
  if (finish === 'length' && toolCalls.length) throw new ResponseParseError('output_truncated', { finishReason: finish, toolCount: toolCalls.length, streamComplete: done });
  for (const call of toolCalls) {
    if (!call.id || !call.function.name) throw new ResponseParseError('missing_tool_identity', { finishReason: finish, toolCount: toolCalls.length, streamComplete: done });
    try { JSON.parse(call.function.arguments); }
    catch { throw new ResponseParseError('invalid_tool_arguments', { finishReason: finish, toolCount: toolCalls.length, streamComplete: done }); }
  }
  const content = contentParts.length ? contentParts.join('') : '';
  const reasoning = reasoningParts.length ? reasoningParts.join('') : '';
  return { choices: [{ message: { role: 'assistant', content: content || null,
    ...(reasoning ? { reasoning_content: reasoning } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], ...(usage ? { usage } : {}) };
}

/* 非流式兼容渠道同样不能把不完整的工具调用交给执行器。 */
export function validateChatResponse(data) {
  const choice = data?.choices?.[0], msg = choice?.message;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) ||
    (msg.content != null && typeof msg.content !== 'string') ||
    (msg.tool_calls != null && !Array.isArray(msg.tool_calls))) throw new ResponseParseError('invalid_response');
  const calls = msg.tool_calls || [], meta = { finishReason: choice.finish_reason, toolCount: calls.length, streamComplete: true };
  if (choice.finish_reason === 'length' && calls.length) throw new ResponseParseError('output_truncated', meta);
  for (const call of calls) {
    if (typeof call?.id !== 'string' || !call.id || typeof call?.function?.name !== 'string' || !call.function.name ||
        typeof call.function.arguments !== 'string') throw new ResponseParseError('missing_tool_identity', meta);
    try { JSON.parse(call.function.arguments); }
    catch { throw new ResponseParseError('invalid_tool_arguments', meta); }
  }
  return data;
}
