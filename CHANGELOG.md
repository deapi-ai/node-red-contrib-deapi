# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-12-01

### Added

- **Audio: fast transcription (short clips)** operation (`transcribe-sync`): fast, synchronous transcription of short audio clips (currently up to 60 s, see [docs.deapi.ai](https://docs.deapi.ai)) with `FluidSpeechPro`. The transcript comes back in the HTTP response, with no job polling. Longer audio needs the regular **transcribe** operation. The language is detected; `{"include_ts": true}` (and `"ts_level": "word"`) in `msg.params` adds timestamps. Clear node status for audio that is too long (the API's message plus a hint to use **transcribe**) and for a 404 or a 422 on `model` (fast transcription not available for the request).
- **Transcribe a voice note** example flow.
- **Text: chat with an LLM** operation (`chat`): chat completions through deAPI's OpenAI-compatible API (`https://oai.deapi.ai/v1`, same API key). `msg.payload` is the user message or an array of messages, `msg.system` an optional system prompt. Settings for temperature, max tokens, reasoning effort and a JSON response (parsed into `msg.payload`); other fields through `msg.params`. The reply is in `msg.payload`, the full completion (with `usage.cost` and `reasoning_content`) in `msg.deapi.chat`. Model suggestions come from `GET /v1/models` (chat models only).
- **Chat URL** in the deAPI config node, to change the base URL of the OpenAI-compatible API.
- **Chat with an LLM** example flow.
- **Web: search** (`web-search`) and **Web: read pages (contents)** (`web-contents`) operations, synchronous: the results come back in one request. Search takes the query in `msg.payload` and returns the results array; contents takes a URL or an array of URLs and returns one entry per page, keeping `status` and `reason` for pages that could not be read. Editor settings for mode, number of results, domains and the content to return (text, excerpts, summary); other fields through `msg.params`. `msg.deapi.cost` holds the amount charged. Web search is in limited availability; accounts without access get a 404, shown as **web search not available**.
- **Search the web and read pages** example flow.

### Changed

- The editor's model suggestions for **transcribe** no longer list synchronous-only models. **Fast transcription** suggests `FluidSpeechPro` directly, because the model catalog does not list it.

## [0.1.1] - 2026-11-18

### Changed

- First release published from GitHub Actions through npm trusted publishing
  with provenance (staged, approved with 2FA). No code changes.

## [0.1.0] - 2026-11-18

First release of `@deapi/node-red-deapi`.

### Added

- **deAPI** node with 11 operations: generate, edit, upscale and remove the background of images, OCR, generate and animate video, text to speech, transcription of audio/video files and URLs (YouTube, X, Twitch, Kick, direct links), music generation and text embeddings.
- **deAPI config** node that keeps the API key in Node-RED credentials.
- Model defaults (size, steps, voice, frame count) read from the deAPI model catalog (`GET /models`, all pages, cached for 10 minutes).
- Model suggestions in the editor for the selected operation, after the config node is deployed.
- Message overrides: `msg.model`, `msg.prompt`, `msg.params`, `msg.filename`, `msg.operation`, `msg.output`.
- Job progress in the node status, `msg.deapi` with `requestId`, `resultUrl`, `price` and the full transcript.
- Three example flows (Menu → Import → Examples).
- Requires Node-RED 4.0 or newer and Node.js 20 or newer. No runtime dependencies.

[0.2.0]: https://github.com/deapi-ai/node-red-contrib-deapi/releases/tag/v0.2.0
[0.1.1]: https://github.com/deapi-ai/node-red-contrib-deapi/releases/tag/v0.1.1
[0.1.0]: https://github.com/deapi-ai/node-red-contrib-deapi/releases/tag/v0.1.0
