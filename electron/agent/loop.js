'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const { createProvider } = require('./providers');
const { writeFileAtomic } = require('../atomic-file');

/** How much of a tool result is kept in the history. */
const MAX_TOOL_CONTENT = 20000;

function truncate(text, limit = MAX_TOOL_CONTENT) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n…[обрезано, всего ${value.length} символов]`;
}

/** Persistent chat sessions on disk, one JSON file per session. */
class SessionStore {
  constructor(dir) {
    this.dir = dir;
    // name -> { mtimeMs, size, summary }: the list is asked for after every
    // turn, and only the files that have changed are parsed again.
    this.summaries = new Map();
    fs.mkdirSync(this.dir, { recursive: true });
  }

  file(sessionId) {
    // The id becomes a file name, so it must not be able to name a path.
    if (!/^[\w-]{1,100}$/.test(String(sessionId))) throw new Error('Некорректный идентификатор диалога.');
    return path.join(this.dir, `${sessionId}.json`);
  }

  load(sessionId) {
    const file = this.file(sessionId);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.messages)) return { ...parsed, id: String(sessionId) };
    } catch {
      // missing or corrupt — start a fresh session
    }
    return { id: String(sessionId), title: 'Новый диалог', messages: [], createdAt: Date.now() };
  }

  save(session) {
    try {
      writeFileAtomic(this.file(session.id), JSON.stringify(session));
    } catch (error) {
      console.error(`[sessions] диалог ${session.id} не сохранён: ${error?.message ?? error}`);
    }
  }

  summary(name) {
    const file = path.join(this.dir, name);
    try {
      const { mtimeMs, size } = fs.statSync(file);
      const cached = this.summaries.get(name);
      if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.summary;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const summary = {
        id: name.slice(0, -'.json'.length),
        title: parsed.title ?? 'Диалог',
        updatedAt: parsed.updatedAt ?? parsed.createdAt ?? 0,
        // Only what the user sees in the feed: questions and answers, not tool results.
        messageCount: Array.isArray(parsed.messages)
          ? parsed.messages.filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content && !m.tool_calls?.length)).length
          : 0,
      };
      this.summaries.set(name, { mtimeMs, size, summary });
      return summary;
    } catch {
      // One unreadable file must not hide all the other dialogs.
      return null;
    }
  }

  list() {
    let names;
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json'));
    } catch {
      return [];
    }
    return names
      .map((name) => this.summary(name))
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  remove(sessionId) {
    const file = this.file(sessionId);
    this.summaries.delete(path.basename(file));
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  }
}

/** How much of the dialog goes into one request, in characters. */
const MAX_HISTORY_CHARS = 300_000;

/**
 * The tail of the dialog that fits the limit. It always starts with a question
 * of the user, so a tool result never loses the call it answers. The file of
 * the session keeps everything.
 */
function recentHistory(messages, limit = MAX_HISTORY_CHARS) {
  let start = messages.length;
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    used += JSON.stringify(messages[index]).length;
    if (used > limit && start < messages.length) break;
    if (messages[index].role === 'user') start = index;
  }
  return start < messages.length ? messages.slice(start) : messages;
}

/** Failures worth another try: the network, the rate limit, an overloaded server. */
function isTransient(error) {
  if (error?.name === 'AbortError') return false;
  if ([429, 500, 502, 503, 504, 529].includes(error?.status)) return true;
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

const RETRY_DELAYS_MS = [1000, 3000];

/** One request to the model, repeated while nothing of the answer has been shown. */
async function requestWithRetry(send, { signal, hasOutput }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length || hasOutput() || signal?.aborted || !isTransient(error)) throw error;
      await sleep(RETRY_DELAYS_MS[attempt], undefined, { signal });
    }
  }
}

/**
 * Closes a turn the user has stopped, so the dialog can go on: every tool call
 * gets a result and the question gets an answer — otherwise the next request
 * would break the contract of the chat API.
 */
function sealStoppedTurn(messages, turnStart, partialText) {
  if (messages.length <= turnStart) return;
  const turn = messages.slice(turnStart);
  const answered = new Set(turn.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  for (const call of turn.flatMap((m) => m.tool_calls ?? [])) {
    if (answered.has(call.id)) continue;
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      name: call.function?.name ?? '',
      content: JSON.stringify({ error: 'Остановлено пользователем.' }),
    });
  }
  messages.push({ role: 'assistant', content: partialText || '(ответ остановлен)' });
}

/**
 * Runs one agent turn: streams the answer and executes tool calls until the
 * model stops asking for tools.
 *
 * The session history is kept in the exact wire format of the chat API
 * ({role, content} / {role:'assistant', tool_calls} / {role:'tool', tool_call_id}),
 * so a later turn can be replayed to the model unchanged.
 */
async function runAgent({
  settings,
  tools,
  session,
  text,
  onEvent,
  signal,
}) {
  const api = settings.api;
  // The provider abstraction hides the dialect: MiniMax, OpenAI-compatible —
  // the loop below is the same for every preset.
  const provider = createProvider(api);
  const messages = [];
  const turnStart = session.messages.length;

  const root = path.resolve(settings.agent.workingDir || process.cwd());
  messages.push({
    role: 'system',
    content: `${settings.agent.systemPrompt}\n\nРабочая папка: ${root}. Относительные пути в инструментах считаются от неё.`,
  });

  // Everything the model said before — already in wire format.
  messages.push(...recentHistory(session.messages));

  const userText = String(text ?? '').trim();
  if (userText) {
    // The question goes into the history before the answer, never after it.
    const userMessage = { role: 'user', content: userText };
    messages.push(userMessage);
    session.messages.push(userMessage);
    if (!session.title || session.title === 'Новый диалог') {
      session.title = userText.slice(0, 60);
    }
  }

  const maxIterations = Math.max(1, Number(settings.agent.maxIterations) || 8);
  const answers = [];
  let iterations = 0;
  let finished = false;
  // The text of the request that is running right now: it is kept if the user
  // stops the agent halfway.
  let partialText = '';

  try {
    while (!finished && iterations < maxIterations) {
      iterations += 1;
      partialText = '';
      let hasOutput = false;

      let assistant = await requestWithRetry(() => provider.streamChat({
        messages,
        tools: tools.definitions,
        signal,
        onDelta: (delta) => {
          hasOutput = true;
          if (delta.type === 'text') {
            partialText += delta.text;
            onEvent?.({ type: 'text.delta', text: delta.text });
          } else if (delta.type === 'reasoning') {
            onEvent?.({ type: 'reasoning.delta', text: delta.text });
          }
        },
      }), { signal, hasOutput: () => hasOutput });

      // The stream reported tool calls but carried no payload — retry once without streaming.
      if (assistant.finish_reason === 'tool_calls' && !assistant.tool_calls?.length) {
        assistant = await provider.chatCompletion({
          messages,
          tools: tools.definitions,
          signal,
        });
      }

      if (assistant.content) answers.push(assistant.content);

      const calls = (assistant.tool_calls ?? []).map((call) => parseCall(call));

      // The assistant turn keeps its tool calls and its reasoning, so the model
      // can continue the same line of thought on the next request.
      const assistantMessage = { role: 'assistant', content: assistant.content ?? '' };
      if (assistant.reasoning_content) assistantMessage.reasoning_content = assistant.reasoning_content;
      if (calls.length) assistantMessage.tool_calls = calls.map((item) => item.call);
      messages.push(assistantMessage);
      session.messages.push(assistantMessage);
      partialText = '';

      finished = !calls.length;

      for (const { call, args, problem } of calls) {
        signal?.throwIfAborted();
        const name = call.function.name;
        onEvent?.({ type: 'tool.start', name, args, callId: call.id });
        let result;
        try {
          if (problem) throw new Error(problem);
          result = await tools.execute(name, args);
          onEvent?.({ type: 'tool.end', name, ok: true, callId: call.id });
        } catch (error) {
          result = { error: String(error?.message ?? error) };
          onEvent?.({ type: 'tool.end', name, ok: false, error: result.error, callId: call.id });
        }
        const content = truncate(typeof result === 'string' ? result : JSON.stringify(result));
        // tool_call_id ties the result back to the call that asked for it.
        const toolMessage = { role: 'tool', tool_call_id: call.id, name, content };
        messages.push(toolMessage);
        session.messages.push(toolMessage);
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      sealStoppedTurn(session.messages, turnStart, partialText);
      session.updatedAt = Date.now();
    }
    throw error;
  }

  if (!finished) {
    onEvent?.({ type: 'notice', text: `Достигнут лимит шагов (${maxIterations}).` });
  }

  session.updatedAt = Date.now();
  return { text: answers.join('\n\n'), iterations };
}

/**
 * The arguments of a call are written by the model and can be broken, for
 * example cut off by the token limit. The model is told about it, and the
 * history keeps valid JSON: strict servers refuse the whole dialog otherwise.
 */
function parseCall(call) {
  const raw = call.function.arguments;
  const withArguments = (text) => ({ ...call, function: { ...call.function, arguments: text } });
  if (!raw) return { call: withArguments('{}'), args: {} };
  try {
    return { call, args: JSON.parse(raw) };
  } catch {
    return {
      call: withArguments('{}'),
      args: {},
      problem: 'Аргументы вызова — не JSON (возможно, ответ обрезан лимитом токенов). Повтори вызов короче.',
    };
  }
}

module.exports = { runAgent, SessionStore, truncate, recentHistory };
