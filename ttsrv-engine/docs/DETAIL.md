# TTS Server engine

Import TTS Server (ttsrv) engine plugins on demand and speak read-aloud through them. The default speech-synthesis provider is switched to this engine, so the experimental read-aloud no longer calls DeepSeek cloud synthesis and nothing is billed there.

## Importing engines

Nothing is scanned from fixed directories. Engines enter the library only when you import them — with the `ttsrv_engine` agent tool (`import` action) by file path or by pasting the JSON/script text:

- TTS Server JSON export bundles (an object or an array of plugin entries, as exported by TTS Server's plugin manager);
- raw `.js` plugin scripts.

Imports are copied into the library (`storeDir`, default `~/.dsh/ttsrv-engine/`), indexed in `manifest.json` with per-engine variable values, and one engine is `active`. `list` shows every imported engine with its id; `select` makes one active; `remove` deletes it. Changes apply immediately — the runtime reloads the active engine without a DSH restart.

## Engine variables

Each engine declares the variables it needs (its ttsrv `defVars`: cookie, apikey, tone, …) and where they come from (`binding: user_input` / `cookies`). Values are stored per engine in the manifest and edited with the tool's `vars` action, e.g. `vars` with `set: {"cookie": "…"}`. Missing required variables are reported in the plugin state and by `list`; synthesis starts once they are filled. Imported files that already carry `userVars` (like the Doubao VoiceGenie export with its Cookie) work as-is, with the tool able to override anything.

## Audio adaptation

The engine's answer must reach DSH as headerless 16-bit little-endian mono PCM:

- `audioFormat: pcm` — the raw engine answer passes straight through; the runtime also overrides the engine's own format/sample-rate variables so services that honor them answer raw PCM (the Doubao VoiceGenie link does).
- `audioFormat: auto` — the first bytes are sniffed; RIFF/WAVE, OggS, ID3 and MPEG frame syncs route the stream through ffmpeg (`-f s16le -ar <declared> -ac 1`), anything else passes through. Use `auto` for engines that ignore variable overrides or hard-code mp3/wav.

Both `PluginJS.getAudioV2` (callback streaming) and the legacy `PluginJS.getAudio(text, locale, voice, speed, volume, pitch)` (returning bytes or base64) engines are supported, plus `ttsrv.httpGetBytes`. The worker reproduces the TTS Server script environment (`Websocket` with custom headers, synchronous `http.get/post`, in-memory `fs`, `logger`, `ttsrv.userVars`), so WebSocket-driven engines run unmodified.

## Management panel

The sidebar gains a "TTS engine" entry: read-aloud status (active engine, voice count, sample rate, which variables are missing), the imported engine list (select/remove), per-engine variable editing (cookie, apikey, …; saving hot-reloads the engine), import by path or pasted content, and a browser-side audition that plays the synthesized WAV. The panel rides `/api/ttsrv-engine/*` routes and requires the GUI's own authentication.

## Configuration

Row `ttsrv-engine`: `providerId`, `audioFormat` (`pcm` or `auto`), `sampleRate`, `gapMs`, `idleTimeoutMs`, `maxCharacters`, `storeDir`. The active engine, its variables, and the library live in the store, not in configuration.

Row `text-to-speech`: `defaultProvider` is overridden to `ttsrv-engine` by this bundle. To move back to DeepSeek synthesis, disable this bundle.

## Limitations

- Only engines written against the JavaScript API surface run; scripts that reach into Java APIs (`java.net.URL`, Android views) cannot run in Node and fail with a clear error.
- ffmpeg must be on the Host's PATH for `auto`-format decoding.
