/**
 * Mock API server for local testing — provider-neutral, it speaks both
 * dialects the app supports.
 *
 *   node scripts/mock-api.mjs [port]
 *
 * The dialect is picked per request by the model name: a model starting with
 * «MiniMax» gets the MiniMax chunk shape; any other model gets the
 * OpenAI-compatible shape — tool-call arguments streamed piece by piece,
 * a separate finish chunk and OpenAI-style errors.
 *
 * Serves the endpoints of both dialects:
 *   GET  /v1/models
 *   POST /v1/chat/completions      (SSE; a tool call on the first turn)
 *   POST /v1/speech_to_text        (MiniMax ASR, multipart)
 *   POST /v1/audio/transcriptions  (OpenAI-compatible ASR, multipart)
 *
 * Error emulation: a model containing «err» answers with the OpenAI-style
 * 401 error, so the error parser of the second preset is testable too.
 */
import http from 'node:http';

export function startMockServer(port = 0, received = { chatBodies: [], asr: [] }) {
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'MiniMax-M3.1-Flash' }, { id: 'MiniMax-M3' }] }));
      return;
    }
    if (req.url.endsWith('/chat/completions')) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        received.chatBodies.push(payload);
        // The model asks for a tool whenever the last message is a fresh
        // question, and answers once the tool result has come back.
        const last = payload.messages[payload.messages.length - 1];
        const wantsTool = last?.role === 'user';
        const openai = !/^MiniMax/.test(payload.model ?? '');
        const shape = payload.messages
          .map((message) => {
            const parts = [message.role];
            if (message.tool_calls?.length) parts.push(`+${message.tool_calls.length}вызова`);
            if (message.tool_call_id) parts.push(`#${message.tool_call_id}`);
            return parts.join('');
          })
          .join(' → ');
        console.log(`[mock/${openai ? 'openai' : 'minimax'}] ${shape}`);

        // The OpenAI-style error shape: a different dialect of failure.
        if (openai && /err/.test(payload.model ?? '')) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message: 'Incorrect API key provided. You can find it in your account settings.',
                type: 'invalid_request_error',
                code: 'invalid_api_key',
              },
            }),
          );
          return;
        }

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        if (wantsTool) {
          if (openai) {
            // The OpenAI-compatible dialect: the arguments of a tool call
            // arrive piece by piece and must be assembled by the client.
            send({ choices: [{ delta: { role: 'assistant', content: 'Смотрю папку.' } }] });
            send({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_1', type: 'function', function: { name: 'list_files', arguments: '' } },
                    ],
                  },
                },
              ],
            });
            send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] });
            send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":""}' } }] } }] });
            send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
          } else {
            send({ choices: [{ delta: { content: 'Смотрю папку.' } }] });
            send({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_1', type: 'function', function: { name: 'list_files', arguments: '{"path":""}' } },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            });
          }
        } else if (openai) {
          send({ choices: [{ delta: { role: 'assistant', content: 'Готово — в папке есть отчёт.md.' } }] });
          send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
        } else {
          send({ choices: [{ delta: { content: 'Готово — в папке есть отчёт.md.' } }] });
          send({ choices: [{ finish_reason: 'stop' }] });
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    // Both ASR dialects answer the same text; each records what it received.
    const isAsr = req.url.endsWith('/speech_to_text') || req.url.endsWith('/audio/transcriptions');
    if (isAsr) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const raw = body.toString('latin1');
        received.asr.push({ path: req.url, raw, headers: { ...req.headers } });
        const hasRiff = raw.includes('RIFF') && raw.includes('WAVE');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            text: hasRiff ? 'это проверка распознавания' : '(не wav)',
            duration: 1.2,
            trace_id: 'mock',
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      resolve({
        server,
        port: actual,
        baseUrl: `http://127.0.0.1:${actual}/v1`,
        received,
        close: () => server.close(),
      });
    });
  });
}

if (process.argv[1] && process.argv[1].endsWith('mock-api.mjs')) {
  const port = Number(process.argv[2] ?? 8731);
  const mock = await startMockServer(port);
  console.log(`[mock-api] слушаю ${mock.baseUrl} (диалект по имени модели: MiniMax* → MiniMax, прочее → OpenAI-совместимый)`);
}
