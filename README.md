# @deapi/node-red-deapi

[Node-RED](https://nodered.org) nodes for [deAPI](https://deapi.ai). They run open-source AI models for images, video, speech, transcription, music, embeddings and chat (LLM), and search the web, with one API key and pay-per-use pricing.

| Operation | Input (`msg.payload`) | Output (`msg.payload`) | Default model |
| --- | --- | --- | --- |
| Image: generate from text | prompt | PNG `Buffer` | FLUX.1 schnell |
| Image: edit with a prompt | image `Buffer`/URL + `msg.prompt` | PNG `Buffer` | FLUX.2 Klein 4B |
| Image: remove background | image `Buffer`/URL | transparent PNG `Buffer` | Ben2 |
| Image: upscale 4x | image `Buffer`/URL | PNG `Buffer` | RealESRGAN x4 |
| Image: extract text (OCR) | image `Buffer`/URL | text | LightOnOCR 3 4B |
| Video: generate from text | prompt | MP4 `Buffer` | LTX-2.5 22B |
| Video: animate an image | image `Buffer`/URL + `msg.prompt` | MP4 `Buffer` | LTX-2.5 22B |
| Audio: text to speech | text | MP3 `Buffer` | Kokoro (41 voices) |
| Audio/Video: transcribe | audio/video `Buffer`, or a YouTube, X, Twitch, Kick or direct URL | text | Whisper Large V3 (CTranslate2) |
| Audio: fast transcription (short clips) | short audio `Buffer` or direct URL | text | FluidSpeechPro |
| Audio: generate music | description (`msg.params.lyrics` optional) | MP3 `Buffer` | ACE-Step 1.5 XL Turbo |
| Text: create embeddings | text | vectors (array) | BGE-M3 |
| Text: chat with an LLM | message, or an array of messages | reply text (or parsed JSON) | seed-2.0-mini |
| Web: search | search query | results (array) | none |
| Web: read pages (contents) | page URL or array of URLs | pages (array) | none |

Every other model in the deAPI catalog can be selected in the **Model** field.

## Install

From the Node-RED editor: **Menu → Manage palette → Install**, search for `@deapi/node-red-deapi` (the palette lists packages from the [Node-RED Flow Library](https://flows.nodered.org)).

Or from your Node-RED user directory (usually `~/.node-red`):

```bash
npm install @deapi/node-red-deapi
```

Then restart Node-RED. Requires Node-RED 4.0 or newer and Node.js 20 or newer. The package has no runtime dependencies. Package page: [npmjs.com/package/@deapi/node-red-deapi](https://www.npmjs.com/package/@deapi/node-red-deapi).

## Setup

1. Create an API key at [app.deapi.ai/settings/api-keys](https://app.deapi.ai/settings/api-keys).
2. Drop a **deAPI** node (category **AI**) into a flow, open it and add a new **deAPI config** with your key.
3. Pick an operation and deploy.

After you deploy the config node, the **Model** field suggests every model available for the selected operation.

## Usage

The node submits a job, waits for it to finish (the node status shows progress) and returns the result:

- `msg.payload`: the file as a `Buffer`, the text, or the embedding vectors
- `msg.contentType`: for example `image/png`, `video/mp4`, `audio/mpeg`
- `msg.deapi`: `{ operation, model, requestId, resultUrl, price }`. For transcription it also has `transcript` with the detected `language` and, if you pass `{"include_ts": true}` in `msg.params`, timestamped `segments`.

Set **Output** to **Result URL only** (or `msg.output = "url"`) to skip the download and get the result URL instead. The URL is valid for a few hours.

### Fast transcription of short audio clips

**Audio: fast transcription (short clips)** is fast transcription for short clips such as voice notes or spoken commands. The transcript comes back in the same HTTP response (about 1.5 s for 10 s of audio): no job, no polling. Longer audio needs the regular **Audio/Video: transcribe**.

- Input: a short audio `Buffer` (or a direct link to an audio file), currently up to 60 s; see the [deAPI docs](https://docs.deapi.ai) for the current limits. MP3, WAV, OGG, FLAC, AAC, M4A, WebM and MP4 work, including browser voice notes.
- Output: the text in `msg.payload`. `msg.deapi.transcript` has the detected `language` and the `duration` in seconds. Pass `{"include_ts": true}` in `msg.params` for timestamped `segments`, or `{"include_ts": true, "ts_level": "word"}` for word timestamps too.
- Audio that is too long fails with the API's message and the status **audio too long: use transcribe**: use **Audio/Video: transcribe** for it.
- Synchronous transcription is in limited availability; accounts without access get a 404 or a 422 on `model`. The node then shows **fast transcription not available**: use **Audio/Video: transcribe** instead.

### Chat (LLM)

**Text: chat with an LLM** sends `msg.payload` to a chat model through deAPI's OpenAI-compatible API (`https://oai.deapi.ai/v1`, same API key) and returns the reply in `msg.payload`. The **Model** field suggests the chat models from `GET /v1/models` (DeepSeek, GLM, Qwen, Kimi, Seed and others).

- `msg.payload`: the user message, or the whole conversation as an array: `[{"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello!"}, {"role": "user", "content": "Tell me a joke"}]`.
- `msg.system` (or the **System** field): a system prompt, added when the messages have none.
- **Temperature**, **Max tokens**, **Reasoning** (`none` turns it off, up to `max`) and **Response: JSON object** are sent only when set. Max tokens includes reasoning tokens. Other Chat Completions fields (`top_p`, `tools`, a `json_schema` response format) go in `msg.params`.
- `msg.deapi.chat`: the full chat completion, with `usage` (tokens and `cost` in USD) and the reasoning text in `choices[0].message.reasoning_content`. `msg.deapi.price` is the exact charge.
- With **Response: JSON object** the reply is parsed into an object.

Each message is one billed request. The node does not stream and does not retry.

### Web search and page contents

**Web: search** and **Web: read pages (contents)** are synchronous: the results come back in one request, with no job and no polling. Web search is in limited availability; accounts without access get a 404, and the node then shows **web search not available**.

- **Web: search**: `msg.payload` is the query. `msg.payload` comes back as the ranked results: `[{ url, title, published_at?, author?, image? }]`. In the editor pick the **Mode** (`balanced` or `quick`), the number of **Results**, **Only domains**, and the **Content** to return with each result (`text`, `excerpts`, `summary`). Other fields go in `msg.params`, for example `{"goal": "peer-reviewed sources", "published_after": "2026-01-01", "country": "PL"}`.
- **Web: read pages (contents)**: `msg.payload` is a page URL or an array of URLs. `msg.payload` comes back as one entry per URL, in order: `{ url, status, title?, text?, excerpts?, summary? }`. With no **Content** ticked the node reads the `text`. Pages that could not be read keep their `status` (`not_found`, `timeout`, `blocked`, `unknown`...) and, for some `unknown` pages, a `reason`; they are not charged.
- `msg.deapi.cost` is the amount charged in USD. See [deapi.ai/pricing](https://deapi.ai/pricing) and the [web search docs](https://docs.deapi.ai/api/v2/web/search.md).

### Overrides from the message

| Property | Example |
| --- | --- |
| `msg.model` | `"ZImageTurbo_INT8"` |
| `msg.prompt` | `"make the background a sunny beach"` |
| `msg.params` | `{"width": 1024, "height": 768}`, `{"voice": "bm_george", "lang": "en-gb", "speed": 1.1}`, `{"duration": 60, "lyrics": "[Instrumental]"}` |
| `msg.filename` | `"meeting.wav"` (name of an uploaded `Buffer`) |
| `msg.system` | `"Answer in one sentence."` (system prompt for chat) |
| `msg.operation` | `"remove-background"` |
| `msg.output` | `"url"` (result URL only, no download) or `"auto"` (file, text or JSON) |

Model defaults (size, steps, voice, frame count) come from the deAPI model catalog, so most operations only need `msg.payload`.

For **Qwen3 TTS VoiceDesign** (`msg.model = "Qwen3_TTS_12Hz_1_7B_VoiceDesign"`) describe the voice in `msg.params`: `{"mode": "voice_design", "instruct": "A warm female voice with a British accent"}`.

## Example flows

Import from **Menu → Import → Examples → @deapi/node-red-deapi**:

- **Product photo cleanup**: image URL → upscale 4x → remove background → transparent PNG on disk
- **Transcribe a video**: YouTube URL → Whisper transcript → text file
- **Transcribe a voice note**: `voice-note.webm` from disk → fast transcript in the debug sidebar
- **Generate image, video and speech**: three prompts → `image.png`, `video.mp4`, `voice.mp3`
- **Chat with an LLM**: a question → short answer from `seed-2.0-mini`, and a product review → JSON with sentiment and summary
- **Search the web and read pages**: a query → top results with excerpts, and two URLs → page text and status

Tip: run **upscale** before **remove background**. The upscaler returns an RGB image, so it would drop the transparency.

## Pricing

You pay deAPI per job, for example about $0.002 for a FLUX image, $0.0003 for a background removal and $0.00003 for a short voice line. See [deapi.ai/pricing](https://deapi.ai/pricing).

## Development

```bash
npm install
npm test                         # mocked tests
npm run test:coverage            # mocked tests with coverage
DEAPI_API_KEY=... npm test       # adds a live end-to-end test
```

## Links

- [deAPI documentation](https://docs.deapi.ai)
- [Issues](https://github.com/deapi-ai/node-red-contrib-deapi/issues)

## License

MIT
