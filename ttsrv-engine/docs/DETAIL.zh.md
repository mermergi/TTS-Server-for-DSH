# TTS 引擎接入

按需导入 TTS Server（ttsrv）格式的网络语音引擎插件，让朗读改用它发声。安装本 Bundle 会把语音合成的默认 provider 切到这个引擎，实验性朗读不再调用 DeepSeek 云端合成，也不产生那边按字符计费的费用。

## 导入引擎

用户自己的引擎不从固定目录扫描，只有通过导入才进入引擎库——侧栏「TTS 引擎」面板（导入路径/粘贴内容、切换、变量、试听都在这里）、或 `ttsrv_engine` 这个 Agent 工具的 `import` 动作，给文件路径或直接粘贴内容。bundle 自带的 `engines/` 是例外：1.0.2 起会在启动时自动登记。

**内置引擎自动入库**：`index.js` 在注册 provider 前读 `package.json` 版本，若 manifest 里的 `bundledEngineVersion` 不同，就把 bundle 内 `engines/*.js` 全部走 `EngineLibrary.importFromPath` 导入，再写回版本号。按版本触发保证「删了不再复活、升级会补齐」；导入顺序把「OpenAI 兼容本地 TTS」排在最前，空库时它成为默认活动引擎。用户导入的插件与内置引擎走同一套 id / 变量元数据逻辑，没有特殊路径。

JSON 导出包自带 `defVars` 变量声明；本仓库新写的裸 `.js` 插件也在顶层用 `vars` 对象显式声明变量（导入时在沙箱里求值读取元数据，必填 / 可选 / 默认值都从声明来），旧式裸 `.js` 插件没有声明时才**扫描代码里的 `ttsrv.userVars` / `userVar(...)` 读取**自动生成变量表（都是可选变量，不阻塞就绪状态）。

运行时带一个 Rhino `java.*` 兼容层：`java.net.URL`（HTTP）、`java.io.BufferedReader/InputStreamReader/OutputStreamWriter`、`java.util.LinkedHashMap` 都落到同步 HTTP 桥上，用 Java 桥发请求的老 .js 引擎在 Node worker 里照常跑（`android.util.Base64` 也补了）。`getVoices` 返回 `{id: 标签}` 普通对象的引擎也支持；`onLoadData` 是可选入口，缺了不再阻断音色列表。

本地模型插件不走这层：直接用 `http.get/post`、`fs.readText/writeText`、`ttsrv.userVars`，音频字节是 `Uint8Array`；写法见仓库 `PLUGIN-GUIDE.md` 的「PC 宿主专用写法」。

**朗读偏好**（manifest `settings`，面板「朗读偏好」页可调）：`speed`（0.20–2.00，1.00 = 原速，按 TTS Server 惯例 ×50 换算成 rate 发给引擎）、`gain`（0.50–3.00，1.00 = 原始，输出 PCM 波形放大，削顶保护）、`autoRead`（自动朗读开关，默认开）、`autoFallback`（合成连续失败自动切备用引擎，默认开）、`skipRegex`（自定义不读规则，每行一条正则）。旧刻度（speed 0-100 / gain 百分比）在 manifest 加载时自动迁移。**回复结束提示音**：Host 监听 `session/event` 的 `turn/end`（`origin === 'subagent'|'side'` 的会话过滤掉），`GET /turns?since=n` 供面板轮询；客户端优先播放上传的自定义音频（`POST /set-chime` 存 `storeDir/chime-custom`，`GET /chime` 取回 base64，浏览器 decodeAudioData 解码），没有就用 Web Audio 合成的双音。开关存 localStorage。

**自动朗读（流式）**：插件监听 `agent/assistant-stream`（agent 循环对每个文本增量实时 dispatch；经真实 cordis 验证，EventsService 会消耗 dispatch 参数里的 carrier 与事件名，监听者收到的 payload 为 `{ agent, frame }`）。attempt 开始时建立增量清洗器 `SpeechStream`（lib/speech-text.js，跨增量携带代码围栏状态），`text-delta` 喂入后攒到 ≥50 字并在句末切出合成片（≤160 字强切），立刻入合成队列——**回复还在生成时就开始合成与播放，不等回合结束**。attempt 结束且 outcome 为 committed `assistant/message` 时把尾巴读出；失败/被弃的 attempt（`assistant/attempt`）静默丢弃。合成流每攒 ~600ms 音频（s16le）即包一个微型 WAV 推入队列（保留最近 16 条），切片点取目标位置附近 100ms 窗口内最近的 16-bit 过零样本，波形跨片连续不产生咔哒声，余量并入下片无损；`GET /auto-read?since=n&wait=1` 长轮询供客户端取走，客户端用 Web Audio 时钟把各片精确排程到前一片结束的位置（`nextStartTime`），片间零间隙、不靠 onended 串链。页面（重）加载的基线会跳过队列里已有的旧片段，但 **15 秒内合成的片段视为进行中的朗读并续播**——重启/刷新落在朗读中间时不会吞掉回复开头。提示音与朗读两个队列的序号都用**启动时间戳作种子**（跨重启单调），否则 host 重启后从 0 重新计数，打开着的页面握着旧 host 的更大游标，`since` 过滤会把所有新音频静默滤掉——重启用页不刷新时表现为"什么都不读了"。流式已读过的回合在 `turn/end` 不再重复兜底；没产生过流式事件的回合仍走 turn/end 全文兜底。整条清洗后为空（纯代码）不读；取消的回合、子代理会话不读。合成失败只记日志不影响后续回合。

**链路诊断**：`storeDir/audio-debug.log` 记录整条音频链路（启动种子、流式帧、切片、合成成败、队列推送、`/auto-read` 与 `/turns` 拉取、客户端拉取/解码/排程）；客户端生命周期经 `POST /client-log` 也写进去，文件超 256KB 自动截断。插件 logger 在生产 host 不落 stdout，排查音频问题看这个文件。

输出格式**永远嗅探**，不看 `audioFormat` 配置：RIFF/OggS/MP3 同步头走 ffmpeg 解码成 s16le，真 PCM 直通——所以 `audioFormat: pcm` 只是发给引擎的格式建议，硬编码回 MP3 的引擎（cosyvoice 系）也能正常出声。音色列表缓存在 manifest（`voiceCache`），启动不再打远端 API；面板「刷新音色列表」清除重拉。`voiceAliases` 给音色起显示名，优先于引擎自带名。合成结果按 `引擎|音色|语速档|增益|文本` 缓存 100 条（内存 LRU），并镜像落盘到 `storeDir/synth-cache/<sha256 前 24 位>.pcm`（上限 200 个文件，按 mtime 淘汰）：**host 重启后重复文本直接吃磁盘缓存，不再重新计费合成**；语速与增益参与键，避免改参后命中旧音频。

**失败自动切引擎**：活动引擎连续 3 次合成失败且 `autoFallback` 开着时，运行时自动把活动引擎切到下一个变量齐全的导入引擎并热重载（单次运行最多切 5 次，防止两个坏引擎来回乒乓）；面板首页的「运行状态」卡片显示切换记录，连续失败计数归零后照常使用。`GET /state` 带 `runtimeStats`（缓存命中/内存条数/磁盘条数/连续失败/fallback 记录）与 `queue`（队列段数/合成中任务数），面板每 5 秒轮询展示。

**朗读替换规则**：`settings.readRules` 存 JSON 数组 `[{ from, to, re }]`——`from` 是要匹配的内容，`to` 是念出来的话（留空 = 匹配部分直接删掉不读），`re` 关掉时 `from` 按普通文字逐字匹配，打开时按正则匹配（不分大小写）。面板「朗读偏好」的「朗读替换规则」卡片可折叠：每条规则一张小卡（目标文本框 + 替换读法框 + 正则开关 + 删除），底部「＋ 添加一条」，再往下有可折叠的「批量导入」——选 .txt/.json/.csv 文件或直接粘贴，**只认其他软件真实导出的格式**（已用真实规则库文件实测），不设自定义写法：Legado 替换净化 / tts-server-android ReplaceRule 导出的 JSON（`{pattern,replacement,isRegex,isEnabled,…}` 或通用 `{match,replace}`——尊重 `isRegex`，已禁用规则与 Legado `@js:` 脚本规则自动跳过，读法里的换行保留，分段规则 `$1\n` 原样生效）；TTS Server 替换插件配对数组 `[["正则","替换"],…]`；阅读 Legado 的 `正则##替换` 行；ag2s TTS 纠正词典（`词=读法` 字面匹配、`r:"正则"=读法`、`#` 注释行）；Excel 导出的 Tab 或单逗号两列（含正则元字符的行自动按正则解析）。读法留空（`##` 后为空）= 匹配部分不读；没有分隔符的行跳过不导入。支持追加/覆盖两种模式，导入后先在编辑器里逐条核对、点「保存」才生效，保存即生效。规则在进入内置清洗（代码块/表格/URL 剥离）之前逐行应用。host 也接受旧行格式 `pattern => replacement`（等价 re:true）；更早的 `skipRegex` 自动迁移。保存时统一校验，非法规则整条拒绝。

- TTS Server 插件管理器导出的 JSON 包（单个对象或数组）；
- 裸的 `.js` 插件脚本。

导入的文件会复制进引擎库（`storeDir`，默认 `~/.dsh/ttsrv-engine/`），在 `manifest.json` 里登记各引擎的变量值，并有一个"活动引擎"。`list` 列出所有已导入引擎及 id；`select` 切换活动引擎；`remove` 删除。变更立即生效——运行时会热重载活动引擎，不需要重启 DSH。

## 引擎变量

每个引擎自己声明需要的变量（ttsrv 的 `defVars`：cookie、apikey、语气等）和来源（`binding: user_input` / `cookies`）。变量按引擎存在 manifest 里，用工具的 `vars` 动作查看和设置，例如 `vars` 带 `set: {"cookie": "…"}`。缺变量会在插件状态和 `list` 里明确报出；补上之后合成即可用。导入文件自带 `userVars` 的（比如豆包 VoiceGenie 导出里带 Cookie）原样可用，工具可以覆盖任何值。

## 音频适配

引擎的回答必须变成 DSH 需要的无头 16 位小端单声道 PCM：

- `audioFormat: pcm`——引擎原始应答直接透传；运行时同时覆盖引擎自己的格式/采样率变量，让服务端直接回裸 PCM（豆包 VoiceGenie 链路支持）。
- `audioFormat: auto`——嗅探开头字节：RIFF/WAVE、OggS、ID3、MPEG 帧同步走 ffmpeg 解码（`-f s16le -ar <声明采样率> -ac 1`），其余按裸 PCM 透传。引擎无视变量覆盖或写死 mp3/wav 时用 `auto`。

支持 `PluginJS.getAudioV2`（回调流式）和老版 `PluginJS.getAudio(text, locale, voice, speed, volume, pitch)`（返回字节数组或 base64）两种入口，也提供 `ttsrv.httpGetBytes`。worker 里复刻了 TTS Server 的脚本环境（`Websocket` 带自定义头、同步 `http.get/post`、内存 `fs`、`logger`、`ttsrv.userVars`），WebSocket 型引擎原样能跑。

## 本地模型引擎插件

仓库 `engines/` 下另有一组只在 DSH PC 宿主运行的插件：GPT-SoVITS、Fish-Speech、IndexTTS、CosyVoice、vits-simple-api、VoiceStudio、OpenAI 兼容。它们对接用户自托管服务，不访问云端，也不做手机端 Rhino 兼容。

- 合成走本机 HTTP：`http.post` / `http.get` 返回 `{ status, text(), json(), bytes() }`，`callback.write(Uint8Array)` 直接收音频。
- multipart 用 `utf8Bytes` / `b64Bytes` / `joinBytes` 自己拼；vm 沙箱没有 `TextEncoder` / `atob` / `Buffer`。
- CosyVoice 本地 FastAPI 返回裸 PCM s16le，插件补 44 字节 WAV 头；其余服务返回 WAV / MP3 等带容器音频，宿主仍按上面的音频适配规则嗅探解码。
- 音色克隆入口：Fish-Speech、IndexTTS、CosyVoice、VoiceStudio 有 `cloneVoices`；GPT-SoVITS 只接受服务端路径 / URL；vits-simple-api 与 OpenAI 兼容靠 `/voice/speakers` 或变量列表手工列音色。
- 本地服务超时受宿主同步 HTTP 桥约束，长文本 CPU 推理建议短句或 GPU。

## 管理面板

侧栏新增「TTS 引擎」入口：显示朗读状态（活动引擎、音色数、采样率、缺哪些变量）、已导入引擎列表（切换/删除）、每个引擎的变量编辑（cookie、apikey 等，保存即热重载）、粘贴或路径导入、以及合成试听（浏览器直接播放 WAV）。面板走 `/api/ttsrv-engine/*` 路由，需要 GUI 登录态。音色列表用引擎自带的中文名显示；带登录页的变量保留「登录页」链接。

## 配置

`ttsrv-engine` 行：`providerId`、`audioFormat`（`pcm` 或 `auto`）、`sampleRate`、`gapMs`、`idleTimeoutMs`、`maxCharacters`、`storeDir`。活动引擎、变量、引擎库都在 store 里，不占配置。

`text-to-speech` 行：`defaultProvider` 已被本 Bundle 覆盖为 `ttsrv-engine`。想回到 DeepSeek 合成，停用本 Bundle 即可。

## 已知限制

- 只能运行按 JavaScript API 面编写的引擎；依赖 Android 控件等 Java UI API 的脚本在 Node 里跑不了。`java.net.URL` / 基础 IO 有兼容 shim，云端老插件可用；本地模型插件按 PC 宿主写法直接用 `http` / `fs`，不依赖 shim。
- `auto` 格式解码需要 Host 的 PATH 里有 ffmpeg。
