'use strict';

const DEFAULT_BASE_URL = 'https://api.deapi.ai/api/v2';
// Chat (LLM) models are served only by the OpenAI-compatible API.
const DEFAULT_OAI_BASE_URL = 'https://oai.deapi.ai/v1';
const CACHE_MS = 10 * 60 * 1000;
const FAILED = new Set(['error', 'failed', 'cancelled', 'canceled']);
// Values in the model catalog "defaults" that are UI placeholders, not real defaults.
const IGNORED_DEFAULTS = new Set(['prompt', 'negative_prompt', 'quality']);
// The API returns at most 100 models per page.
const MODELS_PER_PAGE = 100;

/**
 * Operations supported by the node.
 * input:  'text'  msg.payload is the prompt or text
 *         'file'  msg.payload is an image Buffer or image URL
 *         'media' msg.payload is an audio/video Buffer or a media URL (YouTube, X, Twitch, Kick, direct link)
 *         'audio' msg.payload is an audio/video Buffer or a direct link to an audio/video file (uploaded as source_file)
 * output: 'file' downloads result_url into a Buffer, 'text' returns the text result, 'json' parses the result
 * usesDefaults: true copies every model default (width, height, steps...), an array copies only those keys
 * sync: the response already holds the result (no job, no polling)
 * suggestions: fixed model list for the editor, for models the catalog does not list
 * oai: runs on the OpenAI-compatible API (chat completions), see runChat()
 * web: synchronous web endpoint without a model (search or page contents), see runWeb()
 */
const OPERATIONS = {
  'generate-image': { label: 'Image: generate from text', path: '/images/generations', body: 'json', input: 'text', inference: 'txt2img', defaultModel: 'Flux1schnell', output: 'file', usesDefaults: true, seed: true },
  'edit-image': { label: 'Image: edit with a prompt', path: '/images/edits', body: 'form', input: 'file', fileField: 'image', inference: 'img2img', defaultModel: 'Flux_2_Klein_4B_BF16', output: 'file', needsPrompt: true, usesDefaults: ['steps'], seed: true },
  'remove-background': { label: 'Image: remove background', path: '/images/background-removals', body: 'form', input: 'file', fileField: 'image', inference: 'img-rmbg', defaultModel: 'Ben2', output: 'file' },
  'upscale-image': { label: 'Image: upscale 4x', path: '/images/upscales', body: 'form', input: 'file', fileField: 'image', inference: 'img-upscale', defaultModel: 'RealESRGAN_x4', output: 'file' },
  'image-to-text': { label: 'Image: extract text (OCR)', path: '/images/ocr', body: 'form', input: 'file', fileField: 'image', inference: 'img2txt', defaultModel: 'LightOnOcr_3_4B_Q8', output: 'text' },
  'generate-video': { label: 'Video: generate from text', path: '/videos/generations', body: 'json', input: 'text', inference: 'txt2video', defaultModel: 'Ltx2_5_22B_Dist_INT8', output: 'file', usesDefaults: true, seed: true },
  'animate-image': { label: 'Video: animate an image', path: '/videos/animations', body: 'form', input: 'file', fileField: 'first_frame_image', inference: 'img2video', defaultModel: 'Ltx2_5_22B_Dist_INT8', output: 'file', needsPrompt: true, usesDefaults: true, seed: true },
  'text-to-speech': { label: 'Audio: text to speech', path: '/audio/speech', body: 'json', input: 'text', textField: 'text', inference: 'txt2audio', defaultModel: 'Kokoro', output: 'file', usesDefaults: true },
  'transcribe': { label: 'Audio/Video: transcribe (file or URL)', path: '/audio/transcriptions', body: 'form', input: 'media', inference: 'audio_file2text', defaultModel: 'WhisperLargeV3Ct2', output: 'text' },
  'transcribe-sync': { label: 'Audio: fast transcription (short clips)', path: '/audio/transcriptions/sync', body: 'form', input: 'audio', inference: 'audio_sync2text', defaultModel: 'FluidSpeechPro', suggestions: ['FluidSpeechPro'], output: 'text', sync: true },
  'generate-music': { label: 'Audio: generate music', path: '/audio/music', body: 'form', input: 'text', textField: 'caption', inference: 'txt2music', defaultModel: 'AceStep_1_5_XL_Turbo_INT8', output: 'file', usesDefaults: true, seed: true },
  'embeddings': { label: 'Text: create embeddings', path: '/embeddings', body: 'json', input: 'text', textField: 'input', inference: 'txt2embedding', defaultModel: 'Bge_M3_FP16', output: 'json' },
  'chat': { label: 'Text: chat with an LLM', path: '/chat/completions', input: 'chat', defaultModel: 'seed-2.0-mini', output: 'text', oai: true },
  'web-search': { label: 'Web: search', path: '/web/search', input: 'query', output: 'json', web: true },
  'web-contents': { label: 'Web: read pages (contents)', path: '/web/contents', input: 'urls', output: 'json', web: true },
};

/** Error for a failed deAPI call. Reads both the API v2 shape ({ message, errors }) and the OpenAI shape ({ error: { message } }). */
function apiError(path, status, text) {
  let message = text;
  let errors;
  try {
    const parsed = JSON.parse(text);
    if (parsed.error) {
      message = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || JSON.stringify(parsed.error);
    } else {
      message = parsed.message || text;
      if (parsed.errors) {
        errors = parsed.errors;
        message += ' ' + JSON.stringify(parsed.errors);
      }
    }
  } catch (_) {
    // keep the raw body
  }
  const err = new Error(`deAPI ${path} failed with ${status}: ${message}`);
  err.statusCode = status;
  if (errors) err.errors = errors;
  return err;
}

const WEB_CONTENT_TYPES = ['text', 'excerpts', 'summary'];
const WEB_NOT_AVAILABLE = 'Web search is in limited availability; accounts without access get a 404.';

class DeapiClient {
  constructor({ apiKey, baseUrl, oaiBaseUrl, fetchImpl } = {}) {
    if (!apiKey) throw new Error('deAPI API key is missing. Add it in the deAPI config node.');
    this.apiKey = apiKey;
    this.baseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.oaiBaseUrl = (oaiBaseUrl || DEFAULT_OAI_BASE_URL).replace(/\/+$/, '');
    this.fetch = fetchImpl || globalThis.fetch;
    this.modelsCache = null;
    this.chatModelsCache = null;
  }

  async request(path, init = {}) {
    const res = await this.fetch(this.baseUrl + path, {
      ...init,
      headers: { Accept: 'application/json', Authorization: `Bearer ${this.apiKey}`, ...(init.headers || {}) },
    });
    const text = await res.text();
    if (!res.ok) throw apiError(path, res.status, text);
    return text ? JSON.parse(text) : {};
  }

  /** Call the OpenAI-compatible API. Returns { body, headers }. */
  async oaiRequest(path, init = {}) {
    const res = await this.fetch(this.oaiBaseUrl + path, {
      ...init,
      headers: { Accept: 'application/json', Authorization: `Bearer ${this.apiKey}`, ...(init.headers || {}) },
    });
    const text = await res.text();
    if (!res.ok) throw apiError(path, res.status, text);
    return { body: text ? JSON.parse(text) : {}, headers: res.headers };
  }

  /** Chat models from the OpenAI-compatible model list: the entries with pricing (media models have none). */
  async listChatModels() {
    if (!this.chatModelsCache || Date.now() - this.chatModelsCache.at > CACHE_MS) {
      const { body } = await this.oaiRequest('/models');
      const data = (body.data || []).filter((m) => m && m.pricing);
      this.chatModelsCache = { at: Date.now(), data };
    }
    return this.chatModelsCache.data;
  }

  async listModels() {
    if (!this.modelsCache || Date.now() - this.modelsCache.at > CACHE_MS) {
      const data = [];
      for (let page = 1; ; page++) {
        const body = await this.request(`/models?per_page=${MODELS_PER_PAGE}&page=${page}`);
        const items = body.data || [];
        data.push(...items);
        const lastPage = (body.meta && body.meta.last_page) || 1;
        if (items.length === 0 || page >= lastPage) break;
      }
      this.modelsCache = { at: Date.now(), data };
    }
    return this.modelsCache.data;
  }

  async modelDefaults(slug, keys) {
    const model = (await this.listModels()).find((m) => m.slug === slug);
    if (!model) return {};
    const info = model.info || {};
    const out = {};
    for (const [key, value] of Object.entries(info.defaults || {})) {
      if (IGNORED_DEFAULTS.has(key) || value === null || value === undefined) continue;
      if (Array.isArray(keys) && !keys.includes(key)) continue;
      out[key] = value;
    }
    const limits = info.limits || {};
    const wantsSteps = keys === true || (Array.isArray(keys) && keys.includes('steps'));
    if (out.steps === undefined && wantsSteps && limits.min_steps) out.steps = limits.min_steps;
    if ((info.inference_types || model.inference_types || []).includes('txt2music')) {
      // Music models expect inference_steps / guidance_scale instead of steps.
      delete out.steps;
      if (out.inference_steps === undefined) out.inference_steps = limits.min_steps || 8;
      if (out.guidance_scale === undefined) out.guidance_scale = limits.min_guidance || 1;
    }
    return out;
  }

  async getJob(requestId) {
    const body = await this.request(`/jobs/${encodeURIComponent(requestId)}`);
    return body.data || body;
  }

  async waitForJob(requestId, { timeoutMs = 600000, intervalMs = 2000, onProgress } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const job = await this.getJob(requestId);
      if (job.status === 'done') return job;
      if (FAILED.has(job.status)) {
        const reason = [job.error_code, job.error_reason].filter(Boolean).join(': ') || 'unknown error';
        const err = new Error(`deAPI job ${requestId} failed: ${reason}`);
        err.job = job;
        throw err;
      }
      if (onProgress) onProgress(job);
      if (Date.now() > deadline) throw new Error(`deAPI job ${requestId} did not finish within ${Math.round(timeoutMs / 1000)} s`);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  async download(url) {
    const res = await this.fetch(url);
    if (!res.ok) throw new Error(`Could not download the deAPI result (${res.status})`);
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      contentType: (res.headers.get('content-type') || '').split(';')[0] || undefined,
    };
  }
}

function isUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function firstError(errors, field) {
  const value = errors && errors[field];
  return Array.isArray(value) ? String(value[0] || '') : value ? String(value) : '';
}

/**
 * Turn the fast-transcription errors that mean "use the regular transcription instead" into clear messages.
 * The API sets the length limit and states it in its message, so the message is passed through as is.
 * err.status is a short text for the node status.
 */
function explainSyncError(err) {
  const sourceFile = firstError(err.errors, 'source_file');
  if (err.statusCode === 422 && /\bs long\b|takes up to|too long|longer than/i.test(sourceFile)) {
    err.message = `${sourceFile} Use the "transcribe" operation (regular transcription) for longer audio. (${err.message})`;
    err.status = 'audio too long: use transcribe';
  } else if (err.statusCode === 404 || (err.statusCode === 422 && firstError(err.errors, 'model'))) {
    err.message = `Fast transcription is not available for this request (HTTP 404 / 422 on model). Use the "transcribe" operation (regular transcription). (${err.message})`;
    err.status = 'fast transcription not available';
  }
  return err;
}

/** Build the HTTP request for an operation. Returns { path, init, model }. */
async function buildRequest(client, operationId, { payload, model, prompt, params, filename } = {}) {
  const op = OPERATIONS[operationId];
  if (!op) throw new Error(`Unknown operation "${operationId}"`);
  if (op.oai) throw new Error(`Operation "${operationId}" runs on the OpenAI-compatible API, use buildChatBody()`);
  if (op.web) throw new Error(`Operation "${operationId}" has no job, use buildWebBody()`);
  const slug = model || op.defaultModel;
  const own = {};
  if (op.input === 'text') {
    const text = typeof payload === 'string' || typeof payload === 'number' ? String(payload) : prompt;
    if (!text || !String(text).trim()) throw new Error('msg.payload must contain the text or prompt');
    own[op.textField || 'prompt'] = String(text);
  } else if (op.needsPrompt) {
    const p = prompt || (typeof payload === 'string' && !isUrl(payload) ? payload : undefined);
    if (!p) throw new Error('Set a prompt (node property or msg.prompt) for this operation');
    own.prompt = p;
  }

  const defaults = op.usesDefaults ? await client.modelDefaults(slug, op.usesDefaults) : {};
  const fields = { model: slug, ...defaults, ...own };
  if (operationId === 'generate-music') {
    if (fields.lyrics === undefined) fields.lyrics = '[Instrumental]';
    if (fields.duration === undefined) fields.duration = 30;
  }
  if (op.seed && fields.seed === undefined) fields.seed = -1;
  if (operationId === 'transcribe' || operationId === 'transcribe-sync') fields.include_ts = false;
  Object.assign(fields, params || {});

  if (op.body === 'json') {
    return { path: op.path, model: slug, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields) } };
  }

  const form = new FormData();
  if (op.input === 'media') {
    if (Buffer.isBuffer(payload)) form.append('source_file', new Blob([new Uint8Array(payload)]), filename || 'audio.mp3');
    else if (isUrl(payload)) form.append('source_url', payload.trim());
    else throw new Error('msg.payload must be a Buffer (audio or video file) or a media URL');
  } else if (op.input === 'audio') {
    let buffer = payload;
    if (isUrl(payload)) {
      const file = await client.download(payload.trim());
      if (/^text\//.test(file.contentType || '')) {
        throw new Error('The URL in msg.payload did not return an audio file. Use the "transcribe" operation for YouTube, X, Twitch or Kick links');
      }
      buffer = file.buffer;
    }
    if (!Buffer.isBuffer(buffer)) throw new Error('msg.payload must be a Buffer (audio or video file) or a direct link to one');
    form.append('source_file', new Blob([new Uint8Array(buffer)]), filename || 'audio.mp3');
  } else if (op.input === 'file') {
    let buffer = payload;
    if (isUrl(payload)) buffer = (await client.download(payload.trim())).buffer;
    if (!Buffer.isBuffer(buffer)) throw new Error('msg.payload must be an image Buffer or an image URL');
    form.append(op.fileField, new Blob([new Uint8Array(buffer)]), filename || 'image.png');
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    form.append(key, typeof value === 'object' ? JSON.stringify(value) : typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
  }
  return { path: op.path, model: slug, init: { method: 'POST', body: form } };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return text;
  }
}

/** Fast (synchronous) transcription of short clips: the response holds the transcript, there is no job to poll. */
async function runSync(client, req, timeoutMs) {
  const init = timeoutMs ? { ...req.init, signal: AbortSignal.timeout(timeoutMs) } : req.init;
  let body;
  try {
    body = await client.request(req.path, init);
  } catch (err) {
    throw explainSyncError(err);
  }
  const data = body.data || body;
  const text = typeof data.transcription === 'string' ? data.transcription.trim() : '';
  // Same shape as the async transcript ({ text, language, segments }), plus duration in seconds and ts_level.
  const details = { text, language: data.language, duration: data.duration };
  if (data.ts_level !== undefined) details.ts_level = data.ts_level;
  if (data.segments !== undefined) details.segments = data.segments;
  const job = { request_id: data.request_id, status: 'done', price: data.price, result_url: null };
  return { payload: text, job, requestId: data.request_id, model: req.model, details };
}

/**
 * Build the chat completions body.
 * payload: the user message (string) or an array of chat messages ({ role, content }).
 * system: optional system message, added when the messages have none.
 * params: other chat completions fields (temperature, max_tokens, reasoning_effort, response_format, tools...).
 */
function buildChatBody({ payload, model, system, params } = {}) {
  let messages;
  if (Array.isArray(payload)) {
    if (payload.length === 0 || !payload.every((m) => m && typeof m === 'object' && typeof m.role === 'string')) {
      throw new Error('msg.payload must be the user message (string) or an array of chat messages with a role');
    }
    messages = payload.slice();
  } else if ((typeof payload === 'string' && payload.trim()) || typeof payload === 'number') {
    messages = [{ role: 'user', content: String(payload) }];
  } else {
    throw new Error('msg.payload must be the user message (string) or an array of chat messages with a role');
  }
  if (system && !messages.some((m) => m.role === 'system')) messages.unshift({ role: 'system', content: String(system) });
  // The node returns one complete response, so streaming is always off.
  return { model: model || OPERATIONS.chat.defaultModel, messages, ...(params || {}), stream: false };
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  return '';
}

/** Chat completion on the OpenAI-compatible API. One request: chat POSTs are billed per call, so there is no retry. */
async function runChat(client, input, { output = 'auto', timeoutMs } = {}) {
  const body = buildChatBody(input);
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
  const { body: res, headers } = await client.oaiRequest(OPERATIONS.chat.path, init);
  const choice = (res.choices && res.choices[0]) || {};
  let payload = messageText((choice.message || {}).content);
  const format = body.response_format && body.response_format.type;
  if ((format === 'json_object' || format === 'json_schema') && output !== 'text') {
    const parsed = safeJson(payload);
    if (parsed && typeof parsed === 'object') payload = parsed;
  }
  let price = res.usage && typeof res.usage.cost === 'number' ? res.usage.cost : null;
  if (price === null && headers && headers.get('x-deapi-cost')) {
    const fromHeader = Number(headers.get('x-deapi-cost'));
    if (Number.isFinite(fromHeader)) price = fromHeader;
  }
  const job = { request_id: res.id, status: 'done', price, result_url: null };
  return { payload, job, requestId: res.id, model: res.model || body.model, chat: res };
}

/**
 * Build the JSON body of a web call.
 * web-search:   payload is the query; params are any other search fields (goal, mode, limit, only_domains, include...).
 * web-contents: payload is a URL or an array of URLs; params are text / excerpts / summary / freshness_hours.
 * web holds the editor settings: { mode, limit, onlyDomains, text, excerpts, summary } (unset values are not sent).
 */
function buildWebBody(operationId, { payload, params, web } = {}) {
  const settings = web || {};
  const extra = params || {};
  const chosen = {};
  for (const key of WEB_CONTENT_TYPES) if (settings[key]) chosen[key] = true;

  if (operationId === 'web-search') {
    const query = typeof payload === 'string' || typeof payload === 'number' ? String(payload).trim() : '';
    if (!query) throw new Error('msg.payload must be the search query (string)');
    const body = { query };
    if (settings.mode) body.mode = settings.mode;
    if (Number(settings.limit) > 0) body.limit = Math.floor(Number(settings.limit));
    if (Array.isArray(settings.onlyDomains) && settings.onlyDomains.length) body.only_domains = settings.onlyDomains;
    if (Object.keys(chosen).length) body.include = chosen;
    return { ...body, ...extra };
  }

  if (operationId === 'web-contents') {
    const list = Array.isArray(payload) ? payload : [payload];
    const urls = list.map((u) => (typeof u === 'string' ? u.trim() : u));
    if (urls.length === 0 || !urls.every(isUrl)) throw new Error('msg.payload must be a page URL or an array of page URLs');
    const body = { urls, ...chosen, ...extra };
    // The API refuses a call that asks for no content, so read the text by default.
    if (!WEB_CONTENT_TYPES.some((key) => body[key] !== undefined && body[key] !== false)) body.text = true;
    return body;
  }

  throw new Error(`Unknown web operation "${operationId}"`);
}

/** Web search or page contents: one synchronous call, the results are in the response. */
async function runWeb(client, operationId, input, { timeoutMs } = {}) {
  const op = OPERATIONS[operationId];
  const body = buildWebBody(operationId, input);
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await client.request(op.path, init);
  } catch (err) {
    if (err.statusCode === 404) {
      err.message = `${WEB_NOT_AVAILABLE} (${err.message})`;
      err.status = 'web search not available';
    }
    throw err;
  }
  const data = res && res.results ? res : (res && res.data) || {};
  const results = Array.isArray(data.results) ? data.results : [];
  const cost = typeof data.cost === 'number' ? data.cost : null;
  const job = { request_id: data.request_id, status: 'done', price: cost, result_url: null };
  return { payload: results, job, requestId: data.request_id, model: undefined, cost, web: data };
}

/** Run an operation end to end. Returns { payload, job, requestId, model, contentType, details, chat }. */
async function runOperation(client, operationId, input, { output = 'auto', timeoutMs, intervalMs, onProgress } = {}) {
  const op = OPERATIONS[operationId];
  if (op && op.oai) return runChat(client, input, { output, timeoutMs });
  if (op && op.web) return runWeb(client, operationId, input, { timeoutMs });
  const req = await buildRequest(client, operationId, input);
  if (op.sync) return runSync(client, req, timeoutMs);
  const submitted = await client.request(req.path, req.init);
  const requestId = (submitted.data && submitted.data.request_id) || submitted.request_id;
  if (!requestId) throw new Error('deAPI did not return a request_id');
  const job = await client.waitForJob(requestId, { timeoutMs, intervalMs, onProgress });

  let payload = job.result_url || job.result;
  let contentType;
  let details;
  if (output !== 'url') {
    if (op.output === 'json') {
      let raw = job.result;
      if ((raw === null || raw === undefined) && job.result_url) raw = (await client.download(job.result_url)).buffer.toString('utf8');
      payload = typeof raw === 'string' ? safeJson(raw) : raw;
    } else if (op.output === 'text') {
      let raw = typeof job.result === 'string' && job.result ? job.result : undefined;
      if (raw === undefined && job.result_url) raw = (await client.download(job.result_url)).buffer.toString('utf8');
      if (raw !== undefined) {
        // Some models (for example WhisperLargeV3Ct2) return JSON such as { text, language, segments }.
        const parsed = safeJson(raw.trim());
        if (parsed && typeof parsed === 'object' && typeof parsed.text === 'string') {
          payload = parsed.text.trim();
          details = parsed;
        } else {
          payload = raw.trim();
        }
      }
    } else if (job.result_url) {
      const file = await client.download(job.result_url);
      payload = file.buffer;
      contentType = file.contentType;
    }
  }
  return { payload, job, requestId, model: req.model, contentType, details };
}

module.exports = { DeapiClient, OPERATIONS, buildRequest, buildChatBody, buildWebBody, runOperation, DEFAULT_BASE_URL, DEFAULT_OAI_BASE_URL };
