import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, value, headers = {}) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': body.length,
    ...headers,
  });
  res.end(body);
}

/**
 * Local upstream fixture covering normal JSON, SSE, gzip, embeddings, rerank,
 * images, audio and binary responses. Starts on an ephemeral port.
 */
export async function startMockUpstream() {
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url, 'http://localhost');
    let json = {};
    try {
      if (body.length && /json/i.test(String(req.headers['content-type'] || ''))) {
        json = JSON.parse(body.toString('utf8'));
      }
    } catch {
      json = {};
    }
    const auth = req.headers.authorization || null;

    if (url.pathname === '/gzip') {
      const compressed = gzipSync(Buffer.from(JSON.stringify({
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      })));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': compressed.length,
      });
      return res.end(compressed);
    }

    if (url.pathname === '/v1/chat/completions') {
      if (json.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: json.model,
          choices: [{ index: 0, delta: { content: '你' } }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: json.model,
          choices: [{ index: 0, delta: { content: '好' } }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: json.model,
          choices: [],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 30,
            total_tokens: 150,
            prompt_tokens_details: { cached_tokens: 80 },
          },
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      return sendJson(res, 200, {
        id: 'chatcmpl-mock',
        model: json.model || 'gpt-mock',
        choices: [{ index: 0, message: { role: 'assistant', content: '好' } }],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 30,
          total_tokens: 150,
          prompt_tokens_details: { cached_tokens: 80 },
        },
      }, { authorization: auth || 'missing' });
    }

    if (url.pathname === '/v1/embeddings') {
      return sendJson(res, 200, {
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
        model: json.model || 'embedding-mock',
        usage: { prompt_tokens: 17, total_tokens: 17 },
      });
    }

    if (url.pathname === '/v1/rerank') {
      return sendJson(res, 200, {
        results: [{ index: 0, relevance_score: 0.91 }],
        usage: { total_tokens: 23 },
      });
    }

    if (url.pathname === '/v1/images/generations') {
      return sendJson(res, 200, {
        created: 1,
        data: [
          { url: 'https://example.test/one.png' },
          { b64_json: 'AAAA' },
        ],
        usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      });
    }

    if (url.pathname === '/v1/audio/transcriptions') {
      return sendJson(res, 200, {
        text: 'hello',
        duration: 12.5,
        usage: { type: 'duration', seconds: 12.5 },
      });
    }

    if (url.pathname === '/binary-image') {
      const image = Buffer.from('89504e470d0a1a0a', 'hex');
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': image.length });
      return res.end(image);
    }

    if (url.pathname === '/status/401') {
      return sendJson(res, 401, { error: { message: 'bad key' } });
    }

    if (url.pathname === '/no-usage') {
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === '/echo') {
      return sendJson(res, 200, {
        received: body.length,
        body: body.toString('utf8'),
        authorization: auth,
        cookie: req.headers.cookie || null,
        contentType: req.headers['content-type'] || null,
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      });
    }

    if (url.pathname.startsWith('/raw-url')) {
      return sendJson(res, 200, { url: req.url });
    }

    if (url.pathname === '/array-usage') {
      return sendJson(res, 200, [
        { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40 } },
        { usageMetadata: { candidatesTokenCount: 50 } },
      ]);
    }

    if (url.pathname === '/ndjson-as-json') {
      // Some gateways label NDJSON as application/json; the parser must still
      // detect the line-per-object shape instead of failing one JSON.parse.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(`${JSON.stringify({ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40 } })}\n`);
      res.write(`${JSON.stringify({ usageMetadata: { candidatesTokenCount: 50 } })}\n`);
      return res.end();
    }

    if (url.pathname === '/redirect308') {
      res.writeHead(308, { location: '/v1/chat/completions' });
      return res.end();
    }

    if (url.pathname === '/redirect-self') {
      res.writeHead(302, { location: 'http://localhost:8788/api/overview' });
      return res.end();
    }

    if (url.pathname === '/cookie') {
      return sendJson(res, 200, {
        cookie: req.headers.cookie || null,
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }, { 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] });
    }

    return sendJson(res, 404, { error: 'not found', path: url.pathname });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    server,
    port: address.port,
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
