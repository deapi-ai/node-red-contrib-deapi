'use strict';

const assert = require('assert');
const helper = require('node-red-node-test-helper');
const deapiNode = require('../nodes/deapi.js');
const configNode = require('../nodes/deapi-config.js');
const { DeapiClient, buildRequest, buildChatBody, buildWebBody, runOperation } = require('../lib/client');

helper.init(require.resolve('node-red'));

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function flow(operation, extra = {}) {
  return [
    { id: 'c1', type: 'deapi-config', name: 'deAPI' },
    { id: 'n1', type: 'deapi', deapi: 'c1', operation, wires: [['out']], ...extra },
    { id: 'out', type: 'helper' },
  ];
}

const MODELS = {
  data: [
    { slug: 'Flux1schnell', inference_types: ['txt2img'], info: { defaults: { steps: 4, width: 768, height: 768, quality: null, negative_prompt: 'Negative prompt' }, limits: {} } },
    { slug: 'AceStep_1_5_XL_Turbo_INT8', inference_types: ['txt2music'], info: { defaults: { format: 'mp3' }, limits: { min_steps: 8, min_guidance: 1 } } },
  ],
};

describe('deapi node (mocked API)', function () {
  let realFetch;
  let calls;

  beforeEach(function (done) {
    realFetch = globalThis.fetch;
    calls = [];
    helper.startServer(done);
  });

  afterEach(function (done) {
    globalThis.fetch = realFetch;
    helper.unload().then(() => helper.stopServer(done));
  });

  function mockFetch(responses) {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (!next) throw new Error('unexpected fetch ' + url);
      return typeof next === 'function' ? next(url, init) : next;
    };
  }

  it('loads with its config node', function (done) {
    helper.load([configNode, deapiNode], flow('generate-image', { name: 'img' }), function () {
      const n1 = helper.getNode('n1');
      assert.strictEqual(n1.name, 'img');
      assert.strictEqual(n1.operation, 'generate-image');
      done();
    });
  });

  it('generates an image: model defaults, job polling, Buffer output', function (done) {
    mockFetch([
      jsonResponse(MODELS),
      jsonResponse({ data: { request_id: 'r1' } }),
      jsonResponse({ data: { status: 'processing', progress: 40 } }),
      jsonResponse({ data: { status: 'done', result_url: 'https://results.example/img.png', price: { amount: 0.002 } } }),
      new Response(Buffer.from('PNG'), { headers: { 'Content-Type': 'image/png' } }),
    ]);
    helper.load([configNode, deapiNode], flow('generate-image'), { c1: { apiKey: 'test-key' } }, function () {
      const n1 = helper.getNode('n1');
      helper.getNode('out').on('input', function (msg) {
        try {
          assert.ok(Buffer.isBuffer(msg.payload));
          assert.strictEqual(msg.payload.toString(), 'PNG');
          assert.strictEqual(msg.contentType, 'image/png');
          assert.strictEqual(msg.deapi.requestId, 'r1');
          assert.strictEqual(msg.deapi.model, 'Flux1schnell');
          const submit = calls[1];
          assert.ok(submit.url.endsWith('/images/generations'));
          assert.strictEqual(submit.init.headers.Authorization, 'Bearer test-key');
          const body = JSON.parse(submit.init.body);
          assert.deepStrictEqual(body, { model: 'Flux1schnell', steps: 4, width: 1024, height: 768, prompt: 'a red fox', seed: -1 });
          done();
        } catch (err) {
          done(err);
        }
      });
      // client polls every 2 s by default; shorten for the test
      const client = n1.configNode.getClient();
      const wait = client.waitForJob.bind(client);
      client.waitForJob = (id, opts) => wait(id, { ...opts, intervalMs: 1 });
      n1.receive({ payload: 'a red fox', params: { width: 1024 } });
    });
  });

  it('reports API errors on the node', function (done) {
    mockFetch([jsonResponse({ message: 'Unauthenticated.' }, 401)]);
    helper.load([configNode, deapiNode], flow('remove-background'), { c1: { apiKey: 'bad' } }, function () {
      const n1 = helper.getNode('n1');
      n1.on('call:error', function (call) {
        try {
          assert.match(String(call.args[0]), /401: Unauthenticated/);
          done();
        } catch (err) {
          done(err);
        }
      });
      n1.receive({ payload: Buffer.from('fake-image') });
    });
  });

  it('returns only the result URL when msg.output is "url"', function (done) {
    mockFetch([
      jsonResponse(MODELS),
      jsonResponse({ data: { request_id: 'r2' } }),
      jsonResponse({ data: { status: 'done', result_url: 'https://results.example/img.png' } }),
    ]);
    helper.load([configNode, deapiNode], flow('generate-image'), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          assert.strictEqual(msg.payload, 'https://results.example/img.png');
          assert.strictEqual(msg.deapi.resultUrl, 'https://results.example/img.png');
          assert.strictEqual(calls.length, 3, 'no download');
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: 'a red fox', output: 'url' });
    });
  });

  it('serves the model list for the editor, filtered by operation', function (done) {
    mockFetch([jsonResponse(MODELS)]);
    helper.load([configNode, deapiNode], flow('generate-image'), { c1: { apiKey: 'k' } }, function () {
      helper
        .request()
        .get('/deapi/models/c1?operation=generate-music')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          try {
            assert.deepStrictEqual(res.body, [{ slug: 'AceStep_1_5_XL_Turbo_INT8', name: 'AceStep_1_5_XL_Turbo_INT8' }]);
            assert.ok(calls[0].url.endsWith('/models?per_page=100&page=1'));
            done();
          } catch (e) {
            done(e);
          }
        });
    });
  });

  it('asks to deploy the config node before listing models', function (done) {
    helper.load([configNode, deapiNode], flow('generate-image'), { c1: { apiKey: 'k' } }, function () {
      helper.request().get('/deapi/models/unknown').expect(404, done);
    });
  });

  it('rejects a missing prompt for edit-image', function (done) {
    helper.load([configNode, deapiNode], flow('edit-image'), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      n1.on('call:error', function (call) {
        try {
          assert.match(String(call.args[0]), /prompt/);
          done();
        } catch (err) {
          done(err);
        }
      });
      mockFetch([]);
      n1.receive({ payload: Buffer.from('img') });
    });
  });
});

describe('sync transcription (mocked API)', function () {
  let realFetch;
  let calls;

  beforeEach(function (done) {
    realFetch = globalThis.fetch;
    calls = [];
    helper.startServer(done);
  });

  afterEach(function (done) {
    globalThis.fetch = realFetch;
    helper.unload().then(() => helper.stopServer(done));
  });

  function mockFetch(responses) {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (!next) throw new Error('unexpected fetch ' + url);
      return typeof next === 'function' ? next(url, init) : next;
    };
  }

  function expectError(n1, check, done) {
    const statuses = [];
    n1.on('call:status', (call) => statuses.push(call.args[0]));
    n1.on('call:error', function (call) {
      try {
        check(String(call.args[0]), statuses[statuses.length - 1]);
        done();
      } catch (err) {
        done(err);
      }
    });
  }

  it('returns the transcript from a single request, without polling', function (done) {
    mockFetch([
      jsonResponse({ data: { request_id: 's1', transcription: ' Dzień dobry. To jest test. ', duration: 9.528, language: 'pl', price: 0.003812 } }),
    ]);
    helper.load([configNode, deapiNode], flow('transcribe-sync'), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          assert.strictEqual(msg.payload, 'Dzień dobry. To jest test.');
          assert.strictEqual(msg.deapi.requestId, 's1');
          assert.strictEqual(msg.deapi.model, 'FluidSpeechPro');
          assert.strictEqual(msg.deapi.price, 0.003812);
          assert.strictEqual(msg.deapi.resultUrl, null);
          assert.deepStrictEqual(msg.deapi.transcript, { text: 'Dzień dobry. To jest test.', language: 'pl', duration: 9.528 });
          assert.strictEqual(calls.length, 1, 'no model catalog, no polling');
          const call = calls[0];
          assert.ok(call.url.endsWith('/audio/transcriptions/sync'));
          assert.strictEqual(call.init.method, 'POST');
          assert.strictEqual(call.init.headers.Accept, 'application/json');
          assert.strictEqual(call.init.headers.Authorization, 'Bearer k');
          const form = call.init.body;
          assert.strictEqual(form.get('model'), 'FluidSpeechPro');
          assert.strictEqual(form.get('include_ts'), '0');
          assert.strictEqual(form.get('source_file').name, 'note.webm');
          assert.strictEqual(form.get('source_url'), null);
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: Buffer.from('fake-audio'), filename: 'note.webm' });
    });
  });

  it('passes timestamp options and returns the segments', function (done) {
    const segments = [{ start: 0, end: 1.1, text: 'Dzień dobry.', words: [{ word: 'Dzień', start: 0, end: 0.46 }, { word: 'dobry.', start: 0.46, end: 1.1 }] }];
    mockFetch([jsonResponse({ data: { request_id: 's2', transcription: 'Dzień dobry.', duration: 1.2, language: 'pl', price: 0.0005, ts_level: 'word', segments } })]);
    helper.load([configNode, deapiNode], flow('transcribe-sync', { params: '{"include_ts": true}' }), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          const form = calls[0].init.body;
          assert.strictEqual(form.get('include_ts'), '1');
          assert.strictEqual(form.get('ts_level'), 'word');
          assert.strictEqual(msg.payload, 'Dzień dobry.');
          assert.strictEqual(msg.deapi.transcript.ts_level, 'word');
          assert.deepStrictEqual(msg.deapi.transcript.segments, segments);
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: Buffer.from('fake-audio'), params: { ts_level: 'word' } });
    });
  });

  it('can be selected per message with msg.operation', function (done) {
    mockFetch([jsonResponse({ data: { request_id: 's3', transcription: 'ok', duration: 1, language: 'en', price: 0.0004 } })]);
    helper.load([configNode, deapiNode], flow('transcribe'), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          assert.strictEqual(msg.payload, 'ok');
          assert.strictEqual(msg.deapi.operation, 'transcribe-sync');
          assert.ok(calls[0].url.endsWith('/audio/transcriptions/sync'));
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: Buffer.from('fake-audio'), operation: 'transcribe-sync' });
    });
  });

  it('passes the API message through for audio that is too long, with a hint', function (done) {
    mockFetch([
      jsonResponse({ message: 'The audio is 66.0 s long.', errors: { source_file: ['The audio is 66.0 s long; synchronous transcription takes up to 60 s. Use the asynchronous endpoint.'] } }, 422),
    ]);
    helper.load([configNode, deapiNode], flow('transcribe-sync'), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      expectError(n1, (message, status) => {
        assert.match(message, /^Error: The audio is 66\.0 s long; synchronous transcription takes up to 60 s\. Use the asynchronous endpoint\. Use the "transcribe" operation/);
        assert.deepStrictEqual(status, { fill: 'red', shape: 'ring', text: 'audio too long: use transcribe' });
      }, done);
      n1.receive({ payload: Buffer.from('fake-audio') });
    });
  });

  for (const [name, response] of [
    ['a 404', () => new Response('', { status: 404 })],
    ['a 422 on model', () => jsonResponse({ message: 'This model is not available on your plan.', errors: { model: ['This model is not available on your plan.'] } }, 422)],
  ]) {
    it(`explains that fast transcription is not available (${name})`, function (done) {
      mockFetch([response()]);
      helper.load([configNode, deapiNode], flow('transcribe-sync'), { c1: { apiKey: 'k' } }, function () {
        const n1 = helper.getNode('n1');
        expectError(n1, (message, status) => {
          assert.match(message, /^Error: Fast transcription is not available for this request \(HTTP 404 \/ 422 on model\)\. Use the "transcribe" operation/);
          assert.deepStrictEqual(status, { fill: 'red', shape: 'ring', text: 'fast transcription not available' });
        }, done);
        n1.receive({ payload: Buffer.from('fake-audio') });
      });
    });
  }

  it('passes other validation errors through unchanged', function (done) {
    mockFetch([jsonResponse({ message: 'Not enough balance.', errors: { balance: ['Not enough balance.'] } }, 422)]);
    helper.load([configNode, deapiNode], flow('transcribe-sync'), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      expectError(n1, (message, status) => {
        assert.match(message, /deAPI \/audio\/transcriptions\/sync failed with 422: Not enough balance/);
        assert.doesNotMatch(message, /longer than|not available/);
        assert.match(status.text, /^deAPI \/audio\/transcriptions\/sync failed/);
      }, done);
      n1.receive({ payload: Buffer.from('fake-audio') });
    });
  });

  it('suggests FluidSpeechPro for transcribe-sync without the catalog and hides sync models from transcribe', function (done) {
    mockFetch([
      jsonResponse({
        data: [
          { slug: 'WhisperLargeV3Ct2', inference_types: ['audio_file2text', 'video_file2text', 'audio2text'] },
          { slug: 'FluidSpeechPro', inference_types: ['audio_sync2text'] },
        ],
      }),
    ]);
    helper.load([configNode, deapiNode], flow('transcribe-sync'), { c1: { apiKey: 'k' } }, function () {
      helper
        .request()
        .get('/deapi/models/c1?operation=transcribe-sync')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          try {
            assert.deepStrictEqual(res.body.map((m) => m.slug), ['FluidSpeechPro']);
            assert.strictEqual(calls.length, 0, 'no catalog request');
          } catch (e) {
            return done(e);
          }
          helper
            .request()
            .get('/deapi/models/c1?operation=transcribe')
            .expect(200)
            .end(function (err2, res2) {
              if (err2) return done(err2);
              try {
                assert.deepStrictEqual(res2.body.map((m) => m.slug), ['WhisperLargeV3Ct2']);
                done();
              } catch (e) {
                done(e);
              }
            });
        });
    });
  });
});

describe('sync transcription request builder', function () {
  it('downloads a direct audio link and uploads it as source_file', async function () {
    const urls = [];
    const client = new DeapiClient({
      apiKey: 'k',
      fetchImpl: async (url) => {
        urls.push(String(url));
        return new Response(Buffer.from('OggS'), { headers: { 'Content-Type': 'audio/ogg' } });
      },
    });
    const req = await buildRequest(client, 'transcribe-sync', { payload: 'https://files.example/note.ogg', filename: 'note.ogg' });
    assert.deepStrictEqual(urls, ['https://files.example/note.ogg']);
    assert.strictEqual(req.path, '/audio/transcriptions/sync');
    assert.strictEqual(req.init.body.get('source_file').name, 'note.ogg');
    assert.strictEqual(await req.init.body.get('source_file').text(), 'OggS');
    assert.strictEqual(req.init.body.get('source_url'), null);
  });

  it('rejects a link that returns a web page, such as a YouTube URL', async function () {
    const client = new DeapiClient({ apiKey: 'k', fetchImpl: async () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) });
    await assert.rejects(buildRequest(client, 'transcribe-sync', { payload: 'https://www.youtube.com/watch?v=abc' }), /did not return an audio file.*"transcribe" operation/);
  });

  it('leaves the size limit to the API (no client-side check)', async function () {
    const client = new DeapiClient({ apiKey: 'k', fetchImpl: async () => assert.fail('no request expected') });
    const req = await buildRequest(client, 'transcribe-sync', { payload: Buffer.alloc(20 * 1024 * 1024) });
    assert.strictEqual(req.init.body.get('source_file').size, 20 * 1024 * 1024);
  });

  it('rejects a payload that is neither a Buffer nor a URL', async function () {
    const client = new DeapiClient({ apiKey: 'k', fetchImpl: async () => assert.fail('no request expected') });
    await assert.rejects(buildRequest(client, 'transcribe-sync', { payload: 'hello' }), /must be a Buffer/);
  });
});

describe('chat (mocked OpenAI-compatible API)', function () {
  let realFetch;
  let calls;

  beforeEach(function (done) {
    realFetch = globalThis.fetch;
    calls = [];
    helper.startServer(done);
  });

  afterEach(function (done) {
    globalThis.fetch = realFetch;
    helper.unload().then(() => helper.stopServer(done));
  });

  function mockFetch(responses) {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (!next) throw new Error('unexpected fetch ' + url);
      return typeof next === 'function' ? next(url, init) : next;
    };
  }

  function completion(content, extra = {}) {
    return {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'seed-2.0-mini',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content, reasoning_content: 'thinking...' } }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, cost: 0.0000123 },
      ...extra,
    };
  }

  it('sends the message with the node settings and returns the reply', function (done) {
    const response = completion('Node-RED is a flow-based tool.');
    mockFetch([jsonResponse(response)]);
    const settings = { system: 'Be brief.', temperature: '0.2', maxTokens: '100', reasoningEffort: 'none', responseFormat: 'text' };
    helper.load([configNode, deapiNode], flow('chat', settings), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          assert.strictEqual(msg.payload, 'Node-RED is a flow-based tool.');
          assert.strictEqual(msg.deapi.operation, 'chat');
          assert.strictEqual(msg.deapi.model, 'seed-2.0-mini');
          assert.strictEqual(msg.deapi.requestId, 'chatcmpl-1');
          assert.strictEqual(msg.deapi.price, 0.0000123);
          assert.strictEqual(msg.deapi.resultUrl, null);
          assert.deepStrictEqual(msg.deapi.chat, response);
          assert.strictEqual(msg.deapi.chat.choices[0].message.reasoning_content, 'thinking...');
          assert.strictEqual(calls.length, 1);
          assert.strictEqual(calls[0].url, 'https://oai.deapi.ai/v1/chat/completions');
          assert.strictEqual(calls[0].init.method, 'POST');
          assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer k');
          assert.strictEqual(calls[0].init.headers['Content-Type'], 'application/json');
          assert.deepStrictEqual(JSON.parse(calls[0].init.body), {
            model: 'seed-2.0-mini',
            messages: [
              { role: 'system', content: 'Be brief.' },
              { role: 'user', content: 'What is Node-RED?' },
            ],
            temperature: 0.2,
            max_tokens: 100,
            reasoning_effort: 'none',
            stream: false,
          });
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: 'What is Node-RED?' });
    });
  });

  it('takes a message array, msg.model, msg.system and msg.params; keeps an existing system message', function (done) {
    mockFetch([jsonResponse(completion('Why did the chicken...', { model: 'qwen3.8-flash' }))]);
    helper.load([configNode, deapiNode], flow('chat', { system: 'Node system', params: '{"top_p": 0.5}' }), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          const body = JSON.parse(calls[0].init.body);
          assert.strictEqual(body.model, 'qwen3.8-flash');
          assert.deepStrictEqual(body.messages, messages);
          assert.strictEqual(body.top_p, 0.5);
          assert.strictEqual(body.max_tokens, 50);
          assert.strictEqual(body.stream, false, 'streaming is always off');
          assert.strictEqual(body.temperature, undefined, 'unset settings are not sent');
          assert.strictEqual(msg.deapi.model, 'qwen3.8-flash');
          done();
        } catch (err) {
          done(err);
        }
      });
      const messages = [
        { role: 'system', content: 'Tell jokes.' },
        { role: 'user', content: 'One more' },
      ];
      helper.getNode('n1').receive({ payload: messages, model: 'qwen3.8-flash', system: 'ignored', params: { max_tokens: 50, stream: true } });
    });
  });

  it('adds msg.system to a plain message', function (done) {
    mockFetch([jsonResponse(completion('ok'))]);
    helper.load([configNode, deapiNode], flow('chat'), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function () {
        try {
          assert.deepStrictEqual(JSON.parse(calls[0].init.body).messages, [
            { role: 'system', content: 'From the message' },
            { role: 'user', content: 'hi' },
          ]);
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: 'hi', system: 'From the message' });
    });
  });

  it('parses the reply with Response: JSON object', function (done) {
    mockFetch([jsonResponse(completion('{"sentiment": "mixed", "summary": "Good sound, cheap case"}'))]);
    helper.load([configNode, deapiNode], flow('chat', { responseFormat: 'json' }), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          assert.deepStrictEqual(JSON.parse(calls[0].init.body).response_format, { type: 'json_object' });
          assert.deepStrictEqual(msg.payload, { sentiment: 'mixed', summary: 'Good sound, cheap case' });
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: 'Review: good sound, cheap case' });
    });
  });

  it('reads the price from the X-DeAPI-Cost header when usage has no cost', function (done) {
    const response = completion('ok');
    delete response.usage.cost;
    mockFetch([new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json', 'X-DeAPI-Cost': '0.00002' } })]);
    helper.load([configNode, deapiNode], flow('chat'), { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function (msg) {
        try {
          assert.strictEqual(msg.deapi.price, 0.00002);
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: 'hi' });
    });
  });

  it('reports OpenAI-shaped errors once, without retrying', function (done) {
    mockFetch([jsonResponse({ error: { message: 'Insufficient balance.', type: 'insufficient_quota', code: 'insufficient_balance' } }, 402)]);
    helper.load([configNode, deapiNode], flow('chat'), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      n1.on('call:error', function (call) {
        try {
          assert.match(String(call.args[0]), /\/chat\/completions failed with 402: Insufficient balance\./);
          assert.strictEqual(calls.length, 1);
          done();
        } catch (err) {
          done(err);
        }
      });
      n1.receive({ payload: 'hi' });
    });
  });

  it('rejects a payload that is not a message or a message array', function (done) {
    helper.load([configNode, deapiNode], flow('chat'), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      n1.on('call:error', function (call) {
        try {
          assert.match(String(call.args[0]), /user message \(string\) or an array of chat messages/);
          done();
        } catch (err) {
          done(err);
        }
      });
      mockFetch([]);
      n1.receive({ payload: [{ content: 'no role' }] });
    });
  });

  it('suggests only chat models (entries with pricing) from the OpenAI-compatible model list', function (done) {
    mockFetch([
      jsonResponse({
        object: 'list',
        data: [
          { id: 'seed-2.0-mini', object: 'model', pricing: { prompt: '0.0000001', completion: '0.0000004' } },
          { id: 'WhisperLargeV3Ct2', object: 'model' },
          { id: 'glm-5.3', object: 'model', pricing: { prompt: '0.000001', completion: '0.000003' } },
        ],
      }),
    ]);
    helper.load([configNode, deapiNode], flow('chat'), { c1: { apiKey: 'k' } }, function () {
      helper
        .request()
        .get('/deapi/models/c1?operation=chat')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          try {
            assert.deepStrictEqual(res.body, [
              { slug: 'seed-2.0-mini', name: 'seed-2.0-mini' },
              { slug: 'glm-5.3', name: 'glm-5.3' },
            ]);
            assert.strictEqual(calls[0].url, 'https://oai.deapi.ai/v1/models');
            done();
          } catch (e) {
            done(e);
          }
        });
    });
  });

  it('uses the Chat URL from the config node', function (done) {
    mockFetch([jsonResponse(completion('ok'))]);
    const nodes = flow('chat');
    nodes[0].oaiBaseUrl = 'https://oai.example.test/v1/';
    helper.load([configNode, deapiNode], nodes, { c1: { apiKey: 'k' } }, function () {
      helper.getNode('out').on('input', function () {
        try {
          assert.strictEqual(calls[0].url, 'https://oai.example.test/v1/chat/completions');
          done();
        } catch (err) {
          done(err);
        }
      });
      helper.getNode('n1').receive({ payload: 'hi' });
    });
  });
});

describe('chat body builder', function () {
  it('joins text parts of array content', async function () {
    const client = new DeapiClient({
      apiKey: 'k',
      fetchImpl: async () => jsonResponse({ id: 'c', model: 'm', choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }], usage: {} }),
    });
    const result = await runOperation(client, 'chat', { payload: 'hi' });
    assert.strictEqual(result.payload, 'ab');
    assert.strictEqual(result.job.price, null);
  });

  it('defaults to seed-2.0-mini and never streams', function () {
    assert.deepStrictEqual(buildChatBody({ payload: 'hi', params: { stream: true } }), { model: 'seed-2.0-mini', messages: [{ role: 'user', content: 'hi' }], stream: false });
  });

  it('rejects empty input', function () {
    assert.throws(() => buildChatBody({ payload: '  ' }), /user message/);
    assert.throws(() => buildChatBody({ payload: [] }), /user message/);
  });

  it('is not built as an API v2 request', async function () {
    const client = new DeapiClient({ apiKey: 'k', fetchImpl: async () => assert.fail('no request expected') });
    await assert.rejects(buildRequest(client, 'chat', { payload: 'hi' }), /OpenAI-compatible API/);
  });
});

describe('web search and contents (mocked API)', function () {
  let realFetch;
  let calls;

  beforeEach(function (done) {
    realFetch = globalThis.fetch;
    calls = [];
    helper.startServer(done);
  });

  afterEach(function (done) {
    globalThis.fetch = realFetch;
    helper.unload().then(() => helper.stopServer(done));
  });

  function mockFetch(responses) {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (!next) throw new Error('unexpected fetch ' + url);
      return typeof next === 'function' ? next(url, init) : next;
    };
  }

  function onOutput(done, check) {
    helper.getNode('out').on('input', function (msg) {
      try {
        check(msg);
        done();
      } catch (err) {
        done(err);
      }
    });
  }

  function expectError(n1, check, done) {
    const statuses = [];
    n1.on('call:status', (call) => statuses.push(call.args[0]));
    n1.on('call:error', function (call) {
      try {
        check(String(call.args[0]), statuses[statuses.length - 1]);
        done();
      } catch (err) {
        done(err);
      }
    });
  }

  it('searches with the editor settings and returns the results array', function (done) {
    const results = [
      { url: 'https://example.com/a', title: 'A', published_at: '2026-10-20T08:48:00+00:00', excerpts: ['first'] },
      { url: 'https://example.com/b', title: 'B' },
    ];
    mockFetch([jsonResponse({ request_id: 'w1', cost: 0.0123, results })]);
    const settings = { webMode: 'quick', webLimit: '5', webDomains: 'example.com, docs.example.com', webExcerpts: true };
    helper.load([configNode, deapiNode], flow('web-search', settings), { c1: { apiKey: 'k' } }, function () {
      const statuses = [];
      helper.getNode('n1').on('call:status', (call) => statuses.push(call.args[0]));
      onOutput(done, (msg) => {
        assert.deepStrictEqual(msg.payload, results);
        assert.strictEqual(msg.deapi.operation, 'web-search');
        assert.strictEqual(msg.deapi.requestId, 'w1');
        assert.strictEqual(msg.deapi.cost, 0.0123);
        assert.strictEqual(msg.deapi.price, 0.0123);
        assert.ok(!('model' in msg.deapi) && !('resultUrl' in msg.deapi));
        assert.strictEqual(calls.length, 1, 'one request, no polling, no catalog');
        const call = calls[0];
        assert.strictEqual(call.url, 'https://api.deapi.ai/api/v2/web/search');
        assert.strictEqual(call.init.method, 'POST');
        assert.strictEqual(call.init.headers.Accept, 'application/json');
        assert.strictEqual(call.init.headers['Content-Type'], 'application/json');
        assert.strictEqual(call.init.headers.Authorization, 'Bearer k');
        assert.deepStrictEqual(JSON.parse(call.init.body), {
          query: 'open-source image models',
          mode: 'quick',
          limit: 5,
          only_domains: ['example.com', 'docs.example.com'],
          include: { excerpts: true },
          goal: 'recent releases',
        });
        assert.deepStrictEqual(statuses[statuses.length - 1], { fill: 'green', shape: 'dot', text: 'web-search: 2 results' });
      });
      helper.getNode('n1').receive({ payload: 'open-source image models', params: { goal: 'recent releases' } });
    });
  });

  it('sends only the query when nothing else is set; msg.params can replace include', function (done) {
    mockFetch([jsonResponse({ request_id: 'w2', cost: 0.0101, results: [] }), jsonResponse({ request_id: 'w3', cost: 0.0102, results: [] })]);
    helper.load([configNode, deapiNode], flow('web-search'), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      let count = 0;
      helper.getNode('out').on('input', function (msg) {
        count += 1;
        try {
          if (count === 1) {
            assert.deepStrictEqual(JSON.parse(calls[0].init.body), { query: 'hello' });
            assert.deepStrictEqual(msg.payload, []);
            n1.receive({ payload: 'second', params: { include: { text: { max_length: 500 } } } });
          } else {
            assert.deepStrictEqual(JSON.parse(calls[1].init.body), { query: 'second', include: { text: { max_length: 500 } } });
            done();
          }
        } catch (err) {
          done(err);
        }
      });
      n1.receive({ payload: '  hello ' });
    });
  });

  it('reads pages, keeps the status and reason of pages that were not read', function (done) {
    const results = [
      { url: 'https://example.com', status: 'ok', title: 'Example', text: 'Example Domain' },
      { url: 'https://example.com/missing', status: 'not_found' },
      { url: 'https://unreachable.example/page', status: 'unknown', reason: 'fetch_failed' },
    ];
    mockFetch([jsonResponse({ request_id: 'c1', cost: 0.0103, results })]);
    helper.load([configNode, deapiNode], flow('web-contents', { webText: true, webSummary: true }), { c1: { apiKey: 'k' } }, function () {
      const statuses = [];
      helper.getNode('n1').on('call:status', (call) => statuses.push(call.args[0]));
      onOutput(done, (msg) => {
        assert.deepStrictEqual(msg.payload, results);
        assert.strictEqual(msg.payload[2].reason, 'fetch_failed');
        assert.strictEqual(msg.deapi.cost, 0.0103);
        assert.strictEqual(calls[0].url, 'https://api.deapi.ai/api/v2/web/contents');
        assert.deepStrictEqual(JSON.parse(calls[0].init.body), {
          urls: results.map((r) => r.url),
          text: { max_length: 500 },
          summary: true,
          freshness_hours: 24,
        });
        assert.deepStrictEqual(statuses[statuses.length - 1], { fill: 'green', shape: 'dot', text: 'web-contents: 1/3 pages read' });
      });
      helper.getNode('n1').receive({ payload: results.map((r) => r.url), params: { text: { max_length: 500 }, freshness_hours: 24 } });
    });
  });

  it('reads the text of a single URL when no content is chosen', function (done) {
    mockFetch([jsonResponse({ request_id: 'c2', cost: 0.0103, results: [{ url: 'https://example.com', status: 'ok', text: 'hi' }] })]);
    helper.load([configNode, deapiNode], flow('web-contents'), { c1: { apiKey: 'k' } }, function () {
      onOutput(done, () => {
        assert.deepStrictEqual(JSON.parse(calls[0].init.body), { urls: ['https://example.com'], text: true });
      });
      helper.getNode('n1').receive({ payload: ' https://example.com ' });
    });
  });

  for (const operation of ['web-search', 'web-contents']) {
    it(`explains a 404 as limited availability (${operation})`, function (done) {
      mockFetch([new Response('', { status: 404 })]);
      helper.load([configNode, deapiNode], flow(operation), { c1: { apiKey: 'k' } }, function () {
        const n1 = helper.getNode('n1');
        expectError(n1, (message, status) => {
          assert.match(message, /Web search is in limited availability; accounts without access get a 404\./);
          assert.deepStrictEqual(status, { fill: 'red', shape: 'ring', text: 'web search not available' });
          assert.strictEqual(calls.length, 1);
        }, done);
        n1.receive({ payload: operation === 'web-search' ? 'q' : 'https://example.com' });
      });
    });
  }

  it('passes validation errors through', function (done) {
    mockFetch([jsonResponse({ message: 'The include.summary field is prohibited in quick mode.', errors: { 'include.summary': ['The include.summary field is prohibited in quick mode.'] } }, 422)]);
    helper.load([configNode, deapiNode], flow('web-search', { webMode: 'quick', webSummary: true }), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      expectError(n1, (message) => {
        assert.match(message, /\/web\/search failed with 422: The include\.summary field is prohibited in quick mode\./);
      }, done);
      n1.receive({ payload: 'q' });
    });
  });

  it('rejects input the endpoints cannot take, before any request', function (done) {
    helper.load([configNode, deapiNode], flow('web-contents'), { c1: { apiKey: 'k' } }, function () {
      const n1 = helper.getNode('n1');
      expectError(n1, (message) => {
        assert.match(message, /page URL or an array of page URLs/);
        assert.strictEqual(calls.length, 0);
      }, done);
      mockFetch([]);
      n1.receive({ payload: ['https://example.com', 'not a url'] });
    });
  });

  it('offers no model suggestions for web operations', function (done) {
    mockFetch([]);
    helper.load([configNode, deapiNode], flow('web-search'), { c1: { apiKey: 'k' } }, function () {
      helper
        .request()
        .get('/deapi/models/c1?operation=web-search')
        .expect(200)
        .end(function (err, res) {
          if (err) return done(err);
          try {
            assert.deepStrictEqual(res.body, []);
            assert.strictEqual(calls.length, 0);
            done();
          } catch (e) {
            done(e);
          }
        });
    });
  });
});

describe('web body builder', function () {
  it('requires a query for search', function () {
    assert.throws(() => buildWebBody('web-search', { payload: '  ' }), /search query/);
    assert.throws(() => buildWebBody('web-search', { payload: ['a'] }), /search query/);
  });

  it('keeps a content type set to an object in params and does not add text', function () {
    assert.deepStrictEqual(buildWebBody('web-contents', { payload: ['https://a.example'], params: { excerpts: { query: 'pricing' } } }), {
      urls: ['https://a.example'],
      excerpts: { query: 'pricing' },
    });
  });

  it('is not built as a job request', async function () {
    const client = new DeapiClient({ apiKey: 'k', fetchImpl: async () => assert.fail('no request expected') });
    await assert.rejects(buildRequest(client, 'web-search', { payload: 'q' }), /no job/);
  });
});

describe('request builder', function () {
  const client = new DeapiClient({ apiKey: 'k', fetchImpl: async () => jsonResponse(MODELS) });

  it('sends a media URL as source_url for transcription', async function () {
    const req = await buildRequest(client, 'transcribe', { payload: 'https://www.youtube.com/watch?v=abc' });
    assert.strictEqual(req.path, '/audio/transcriptions');
    assert.strictEqual(req.init.body.get('source_url'), 'https://www.youtube.com/watch?v=abc');
    assert.strictEqual(req.init.body.get('model'), 'WhisperLargeV3Ct2');
  });

  it('adds music-specific defaults', async function () {
    const req = await buildRequest(client, 'generate-music', { payload: 'lo-fi piano' });
    const form = req.init.body;
    assert.strictEqual(form.get('caption'), 'lo-fi piano');
    assert.strictEqual(form.get('lyrics'), '[Instrumental]');
    assert.strictEqual(form.get('inference_steps'), '8');
    assert.strictEqual(form.get('guidance_scale'), '1');
    assert.strictEqual(form.get('format'), 'mp3');
  });

  it('fills text-to-speech lang and voice from the defaults of non-Kokoro models', async function () {
    const tts = new DeapiClient({
      apiKey: 'k',
      fetchImpl: async () =>
        jsonResponse({ data: [{ slug: 'Chatterbox', inference_types: ['txt2audio'], info: { defaults: { lang: 'en', voice: 'default', speed: 1, format: 'mp3', sample_rate: 24000 } } }] }),
    });
    const req = await buildRequest(tts, 'text-to-speech', { payload: 'Hello there', model: 'Chatterbox', params: { lang: 'de' } });
    assert.deepStrictEqual(JSON.parse(req.init.body), { model: 'Chatterbox', lang: 'de', voice: 'default', speed: 1, format: 'mp3', sample_rate: 24000, text: 'Hello there' });
  });

  it('uploads an image Buffer under the operation field name', async function () {
    const req = await buildRequest(client, 'animate-image', { payload: Buffer.from('img'), prompt: 'orbit' });
    assert.ok(req.init.body.get('first_frame_image'));
    assert.strictEqual(req.init.body.get('prompt'), 'orbit');
  });
});

describe('model catalog', function () {
  it('requests 100 models per page, follows meta.last_page and caches the result', async function () {
    const urls = [];
    const pages = [[{ slug: 'A' }, { slug: 'B' }], [{ slug: 'C' }]];
    const client = new DeapiClient({
      apiKey: 'k',
      fetchImpl: async (url) => {
        urls.push(String(url));
        const page = Number(new URL(String(url)).searchParams.get('page'));
        return jsonResponse({ data: pages[page - 1], meta: { current_page: page, last_page: pages.length } });
      },
    });
    assert.deepStrictEqual((await client.listModels()).map((m) => m.slug), ['A', 'B', 'C']);
    await client.listModels();
    assert.deepStrictEqual(urls, [
      'https://api.deapi.ai/api/v2/models?per_page=100&page=1',
      'https://api.deapi.ai/api/v2/models?per_page=100&page=2',
    ]);
  });

  it('stops on an empty page even without pagination metadata', async function () {
    let count = 0;
    const client = new DeapiClient({
      apiKey: 'k',
      fetchImpl: async () => {
        count += 1;
        return jsonResponse({ data: [], meta: { last_page: 5 } });
      },
    });
    assert.deepStrictEqual(await client.listModels(), []);
    assert.strictEqual(count, 1);
  });
});

describe('deapi node (live API)', function () {
  before(function () {
    if (!process.env.DEAPI_API_KEY) this.skip();
  });
  beforeEach(function (done) {
    helper.startServer(done);
  });
  afterEach(function (done) {
    helper.unload().then(() => helper.stopServer(done));
  });

  function liveRun(operation, msg, check) {
    return new Promise((resolve, reject) => {
      helper.load([configNode, deapiNode], flow(operation), { c1: { apiKey: process.env.DEAPI_API_KEY } }, function () {
        const n1 = helper.getNode('n1');
        n1.on('call:error', (call) => reject(call.args[0]));
        helper.getNode('out').on('input', (out) => {
          try {
            check(out);
            resolve(out);
          } catch (err) {
            reject(err);
          }
        });
        n1.receive(msg);
      });
    });
  }

  it('generates an image, removes its background and reads speech back', async function () {
    const img = await liveRun('generate-image', { payload: 'A green apple on a white table, product photo' }, (m) => {
      assert.ok(Buffer.isBuffer(m.payload) && m.payload.length > 10000);
      assert.strictEqual(m.contentType, 'image/png');
    });
    await helper.unload();
    await liveRun('remove-background', { payload: img.payload }, (m) => assert.ok(m.payload.length > 10000));
    await helper.unload();
    const speech = await liveRun('text-to-speech', { payload: 'Hello from Node-RED.' }, (m) => assert.ok(m.payload.length > 1000));
    await helper.unload();
    await liveRun('transcribe', { payload: speech.payload }, (m) => assert.match(m.payload.toLowerCase(), /hello/));
  });
});
