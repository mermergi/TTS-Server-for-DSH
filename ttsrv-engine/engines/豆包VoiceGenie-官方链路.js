// ============================================================================
// 豆包 VoiceGenie TTS —— 官方正链路版（v1）
//
// 跟旧的「豆包修复版」完全不是一条管子：
//   旧: wss://ws-samantha.doubao.com/samantha/audio/tts   （冒牌扩展 + 编 device_id，会被风控 block）
//   新: wss://frontier-audio-web-ws.doubao.com/api/v2/sami/voicegenie  （网页版自己在用的官方链路）
//
// 协议（逆向自官方 s2-doubao-speech-sdk，并在真机上跑通验证过）：
//   帧 = protobuf { 2:appkey, 3:"VoiceGenie", 5:方法名, 6:JSON载荷, 8:task_id }
//   ① {5:"StartTask",6:"{}"}                         -> {4:"TaskStarted", 1:task_id}
//   ② {5:"StartSession",6:<config>,8:task_id}        -> {4:"SessionStarted"}
//        config={"request_type":5,                     ← 5=TEXT_TTS（能念任意文本的关键）
//                "tts":{"speaker":<音色id>,
//                       "audio_config":{"bit_rate":32000,"format":"ogg_opus","sample_rate":24000},
//                       "extra":{"post_process":{"pitch":0,"speech_rate":1}}}}
//   ③ {5:"BidirectionalTTS",6:'{"text":"<任意文本>"}',8:task_id}
//   ④ {5:"EndTTS",8:task_id}                          -> TTSResponse(音频) + TTSEnded
//   ⑤ {5:"FinishSession",8:task_id}                   -> {4:"SessionFinished",5:20000000}
//   心跳 {5:"Ping"} -> {4:"Pong"}；打断 {5:"CancelSession"}
//
// 一条连接可以连念多句：StartTask 一次，之后每句 StartSession → ③④ → ⑤。
//
// ⚠️ ⑤ 不能省（v8 修的就是这个）：
//    念完一句服务端不会自己把 session 放掉。不发 FinishSession 就接着 StartSession，
//    会被判 40100003 DuplicateStartSession —— 上层只看到超时+空错误，UI 显示 null，
//    而且是"第一句好、第二句 null"地循环。
//    对照实验（一条连接连念 3 句）：不发=第2/3句全挂；发 FinishSession=3 句全过。
//    另外 v8 还在请求内部兜了一层：万一还是被拒，就地重连重试（最多 2 次），不把 null 甩出去。
//
// 收到的音频在 protobuf 的 field 8 里（不管 mp3/wav/ogg 都是这个字段）。
//
// ⚠️ 采样率陷阱（v7 修的就是这个，别再踩）：
//    TTS Server 的管线是「我声明采样率 X，它就相信解码后是 X」——
//    BasicAudioFormat.sampleRate 同时喂给 AudioProcessingPipeline 的输入格式、
//    给 Sonic 算 rate=源/目标、还给最后的 WAV 头 / AudioTrack。
//    而 **Opus 解码器恒定吐 48kHz**（Opus 内部就是 48k），
//    ogg_opus 的 OpusHead 里写的 24000 只是编码端的输入率，骗人的。
//    于是：声明的 24000 + 实际的 48000 → 48k 的 PCM 被写进 24000 的 WAV 头 →
//    播放时长×2、音调掉一个八度（听起来就是"音调变了"）。
//    实测：同一句文本，直连 5.080s / 中转出来 10.227s，样本数只差 0.8%。
//    → 所以默认用 mp3：mp3 解码器老实按文件里的采样率吐 PCM，声明 24000 就是 24000。
//      已验证：format=mp3 拿到的是 ID3 ... 24000Hz 的真 24k 流；
//              format=wav 也是真 24k（RIFF + fmt 里 24000），但体积大 9 倍；
//              format=pcm 是裸 PCM，没有文件头，解码器不认。
//
// ✅ 语气（v9 加的）：StartSession 的 tts.context_texts = 火山 TTS 2.0 的 voice instruction。
//    实测唯一能改「语气」的入口：愤怒 F0↑30%、耳语能量↓61%时长+19%、悲伤/温柔同理。
//    空的 [] 和无意义文本与基线完全一致 → 服务端是真的解析指令，不是碰巧变声。
//    朗读配置界面里多了一个「语气 / tone」下拉，值存 ttsrv.tts.data['tone']。
//    ⚠️ 放 tts.extra.context_texts 一律被忽略，必须在 tts 这一层。
//
// ⚠️ 老规矩：如果这次一句音频都没出来，TTS Server 仍然会 done() 崩进程（它的老毛病）。
//    所以还是建议配「备用配置」——那才是真正止血的地方。
// ============================================================================

let cookie = ttsrv.userVars['cookie']
let gapMs = parseInt(ttsrv.userVars['gap_ms'], 10)
if (!(gapMs >= 0)) gapMs = 500
let mapRate = ttsrv.userVars['map_rate'] !== '0'   // 是否把 TTS Server 的语速/音调映射过去

var APPKEY = ttsrv.userVars['appkey'] || "GOqQpfo1fO7slHv8"   // 飞书账号那把是 F5tdjWzsqEUUQsLJ
let defaultSpeaker = ttsrv.userVars['default_speaker'] || ""  // TTS Server 没传音色时的兜底

// 音频格式：mp3 = 真 24k（默认）；wav = 真 24k 但大 9 倍；ogg_opus = 最省流量，但采样率会骗人
var fmt = ttsrv.userVars['format'] || "mp3"
if (fmt !== "mp3" && fmt !== "wav" && fmt !== "ogg_opus") fmt = "mp3"
// 采样率：必须和 TTS 配置里「音频格式 → 采样率」一致，不然音调还是会歪
var sampleRate = parseInt(ttsrv.userVars['sample_rate'], 10)
if (!(sampleRate > 0)) sampleRate = 24000
var rateChecked = 0
var NS = "VoiceGenie"
var HOST = "wss://frontier-audio-web-ws.doubao.com/api/v2/sami/voicegenie"
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"

var ws = null
var wsUrl = null
var taskId = null
var sessionReady = false
var busy = false
var cur = null
var callback = null
var gotAudio = false
var lastErr = ""
var sessRetry = 0
var queue = []
var lastStartAt = 0
var reqStartAt = 0

function check() { if (!cookie) throw "未设置变量Cookie" }
function now() { return new Date().getTime() }
function id() {
    var a = Math.floor(1e8 + 9e8 * Math.random())
    var b = Math.floor(1e8 + 9e8 * Math.random())
    return String(a) + String(b)
}
function log(m) { try { logger.i("VoiceGenie: " + m) } catch (e) { } }

// TTS Server 是直接把一个 Java Map 丢进来的（invokeMethod(..., map, ...)），
// 而且它的 Rhino 不拆 Java 字符串的包 —— 所以必须显式转成 JS 原始值，
// 否则 JSON.stringify 出来是 {}，服务端就回 TTSInvalidSpeaker: EmptySpeaker。
function S(v) { if (v === null || v === undefined) return ""; return "" + v }
function N(v) { var x = parseFloat("" + v); return isNaN(x) ? 0 : x }
var dumped = 0
function dumpRequest(req) {
    if (dumped >= 5) return
    dumped++
    try {
        var it = null, out = [], k
        for (k in req) { out.push(one(req[k], k)) }        // 如果是个普通 JS 对象
        if (out.length === 0) {                            // 如果是 Java Map 包装
            it = req.keySet().iterator()
            while (it.hasNext()) { k = String(it.next()); out.push(one(req.get(k), k)) }
        }
        log("request 字段: " + out.join("  "))
    } catch (e) { log("dump 失败: " + e) }
    function one(v, k) {
        var s = (v === null || v === undefined) ? "null" : ("" + v)
        return k + "=[" + s.length + "]" + (s.length > 10 ? s.substring(0, 10) + "…" : s)
    }
}

// ---------------------------------------------------------------- 编解码
function utf8Bytes(s) {
    var out = []
    for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i)
        if (c < 0x80) out.push(c)
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
        else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
            var c2 = s.charCodeAt(++i)
            var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00)
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
        } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    }
    return out
}
function utf8Decode(b, from, to) {
    var s = "", i = from
    while (i < to) {
        var x = b[i++]
        if (x < 0x80) s += String.fromCharCode(x)
        else if (x < 0xe0) { var y = b[i++]; s += String.fromCharCode(((x & 31) << 6) | (y & 63)) }
        else if (x < 0xf0) { var y = b[i++], z = b[i++]; s += String.fromCharCode(((x & 15) << 12) | ((y & 63) << 6) | (z & 63)) }
        else {
            var y = b[i++], z = b[i++], w = b[i++]
            var cp = ((x & 7) << 18) | ((y & 63) << 12) | ((z & 63) << 6) | (w & 63)
            cp -= 0x10000
            s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023))
        }
    }
    return s
}
function vi(n) {
    var o = []
    while (true) { var b = n & 0x7f; n = n >>> 7; if (n) o.push(b | 0x80); else { o.push(b); break } }
    return o
}
function fstr(f, s) {
    var b = utf8Bytes(s)
    return vi((f << 3) | 2).concat(vi(b.length), b)
}
function toU8(bytes) {                    // -> Rhino 的 Uint8Array（能发二进制帧）
    var a = new Uint8Array(bytes.length)
    for (var i = 0; i < bytes.length; i++) a[i] = bytes[i] & 0xff
    return a
}
function frameBytes(method, payload, task) {
    var b = fstr(2, APPKEY).concat(fstr(3, NS), fstr(5, method))
    if (payload != null) b = b.concat(fstr(6, payload))
    if (task) b = b.concat(fstr(8, task))
    return b
}
function bufToArray(buf) {                // 收到的 ArrayBuffer -> 数字数组
    var u8 = new Uint8Array(buf)
    var out = [], n = u8.length
    for (var i = 0; i < n; i++) out.push(u8[i])
    return out
}
function parseFrame(b) {                  // 取字段：{f: {num|str|off/len}}
    var i = 0, out = {}
    while (i < b.length) {
        var key = b[i++], f = key >> 3, wt = key & 7, v = 0, sh = 0, c
        if (wt === 0) {
            do { c = b[i++]; v += (c & 0x7f) * Math.pow(2, sh); sh += 7 } while (c & 0x80)
            out[f] = { num: v }
        } else if (wt === 2) {
            var len = 0; sh = 0
            do { c = b[i++]; len += (c & 0x7f) * Math.pow(2, sh); sh += 7 } while (c & 0x80)
            var st = i; i += len
            var rec = { off: st, len: len, bytes: b }
            if (len >= 4 && b[st] === 0x4f && b[st + 1] === 0x67 && b[st + 2] === 0x67 && b[st + 3] === 0x53) rec.ogg = true
            try { rec.str = utf8Decode(b, st, st + len) } catch (e) { }
            out[f] = rec
        } else break
    }
    return out
}

// 实测音频真身采样率（只在第一块上做一次，纯粹为了打日志/打脸：声明错了要能立刻看见）
function sniffRate(b, off, len) {
    // Ogg Opus: OpusHead 里的 24000 只是编码端输入率，解码器恒定输出 48000 → 如实报 48000
    if (len > 19 && b[off] === 0x4f && b[off + 1] === 0x67 && b[off + 2] === 0x67 && b[off + 3] === 0x53) {
        return 48000
    }
    // WAV: RIFF....WAVE + 遍历 chunk 找 fmt ，采样率在 fmt 里的第 4 字节起（小端 4 字节）
    if (len > 44 && b[off] === 0x52 && b[off + 1] === 0x49 && b[off + 2] === 0x46 && b[off + 3] === 0x46) {
        var i2 = off + 12
        while (i2 + 24 <= off + len) {
            var id = String.fromCharCode(b[i2], b[i2 + 1], b[i2 + 2], b[i2 + 3])
            var sz = b[i2 + 4] | (b[i2 + 5] << 8) | (b[i2 + 6] << 16) | (b[i2 + 7] << 24)
            if (id === "fmt ") return b[i2 + 12] | (b[i2 + 13] << 8) | (b[i2 + 14] << 16) | (b[i2 + 15] << 24)
            i2 += 8 + (sz < 0 ? 0 : sz) + (sz & 1)
        }
        return 0
    }
    // MP3: 先跳过 ID3v2（10 字节头 + syncsafe 长度），再找帧同步 0xFF 0xEx
    var p = off, end = off + len
    if (len > 10 && b[off] === 0x49 && b[off + 1] === 0x44 && b[off + 2] === 0x33) {
        var tagLen = ((b[off + 6] & 0x7f) << 21) | ((b[off + 7] & 0x7f) << 14) | ((b[off + 8] & 0x7f) << 7) | (b[off + 9] & 0x7f)
        p = off + 10 + tagLen
    }
    while (p + 3 < end) {
        if (b[p] === 0xff && (b[p + 1] & 0xe0) === 0xe0) {
            var ver = (b[p + 1] >> 3) & 3      // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
            var idx = (b[p + 2] >> 2) & 3      // 3 = 保留
            if (ver === 1 || idx === 3) { p++; continue }
            var t1 = [44100, 48000, 32000]
            var t2 = [22050, 24000, 16000]
            var t25 = [11025, 12000, 8000]
            return ver === 3 ? t1[idx] : (ver === 2 ? t2[idx] : t25[idx])
        }
        p++
    }
    return 0
}

// ---------------------------------------------------------------- 入口
let PluginJS = {
    "name": "豆包 VoiceGenie（官方链路）",
    "id": "doubao.com",                 // 保持原 id，已有音色配置不丢
    "author": "TTS Server",
    "version": 9,
    'iconUrl': `https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao/web/logo-icon.png`,
    'vars': {
        cookie: { label: "Cookie", hint: "完整的请求头Cookie（跟旧插件一样的抓法）", loginUrl: 'https://www.doubao.com/chat', binding: 'cookies', ua: "mobile" },
        format: { label: "音频格式", hint: "mp3=真24k（推荐）；wav=真24k但大9倍；ogg_opus=最省流量，但Opus解码器恒定输出48k，会让TTS Server把48k的PCM当成配置里的采样率播→音调掉一个八度", value: "mp3" },
        sample_rate: { label: "采样率", hint: "必须和 TTS 配置里「音频格式 → 采样率」一模一样，默认 24000", value: "24000" },
        gap_ms: { label: "请求最小间隔(毫秒)", hint: "两次请求至少隔这么久，太密就跳过", value: "500" },
        map_rate: { label: "映射语速/音调", hint: "1=把播放器的语速音调传过去，0=固定 1.0/0", value: "1" },
        appkey: { label: "appkey(一般不用改)", hint: "网页版硬编码常量；飞书企业账号是 F5tdjWzsqEUUQsLJ", value: "" },
        default_speaker: { label: "兜底音色(可留空)", hint: "当朗读引擎没选音色时用这个 style_id", value: "" },
        tone_text: { label: "自定义语气指令(可留空)", hint: "填了就优先于朗读配置界面里选的「语气」。英文效果实测最稳，例：Can you speak in a gentle, soft and tender tone?", value: "" }
    },

    "onStop": function () {
        queue = []
        try { if (ws != null && sessionReady) ws.send(toU8(frameBytes("CancelSession", null, taskId))) } catch (e) { }
        if (ws != null) { try { ws.cancel() } catch (e) { } ws = null }
        taskId = null; sessionReady = false
    },

    "getAudioV2": function (request, callback2) {
        check()
        // 上一个请求卡死了（TTS Server 那边 5 秒就会重试）→ 直接放弃它，别堵住队列
        if (busy && now() - reqStartAt > 6000) {
            log("上个请求超时未收尾，放弃它")
            var old = callback
            callback = null; cur = null; busy = false
            try { if (ws != null) ws.cancel() } catch (e) { }
            ws = null; taskId = null; sessionReady = false
            if (old) { try { old.error("VoiceGenie: 等待超时，已重连") } catch (e) { } }
        }
        queue.push({ request: request, callback: callback2 })
        pump()
    },
}

function detach() {
    var cb = callback
    callback = null; cur = null; busy = false
    return cb
}
function succeed() {
    var cb = detach()
    if (cb) { try { cb.close() } catch (e) { } }
    pump()
}
function fail(msg) {
    lastErr = msg
    log("失败 -> " + msg)
    var cb = detach()
    if (cb) { try { cb.error(msg) } catch (e) { } }
    // 连接状态可能已经脏了，丢掉重来
    try { if (ws != null) ws.cancel() } catch (e) { }
    ws = null; wsUrl = null; taskId = null; sessionReady = false
    pump()
}

function pump() {
    if (busy || queue.length == 0) return
    var job = queue.shift()
    busy = true
    callback = job.callback
    gotAudio = false
    lastErr = ""
    sessRetry = 0
    dumpRequest(job.request)
    cur = {
        text: S(job.request.text),
        speaker: S(job.request.voice) || pickSpeaker(),
        rate: N(job.request.rate),
        pitch: N(job.request.pitch),
        toneText: pickTone()
    }
    var t = now()
    if (t - lastStartAt < gapMs) { fail("请求太密（间隔 " + (t - lastStartAt) + "ms）"); return }
    lastStartAt = t
    reqStartAt = t
    if (!cur.speaker) {
        fail("没拿到音色（朗读引擎里没选、default_speaker 也空、音色列表也拉不到）—— 去插件变量 default_speaker 填一个 style_id")
        return
    }
    if (!cur.text) { fail("文本是空的"); return }
    log("请求 len=" + cur.text.length + " voice=[" + cur.speaker + "]")
    reuseOrConnect()
}

function connect(attempt) {
    if (ws != null) { try { ws.cancel() } catch (e) { } ws = null }
    var did = id()
    wsUrl = HOST + "?api_app_key=" + encodeURIComponent(APPKEY) + "&namespace=" + NS
        + "&version_code=20800&language=zh&device_platform=web&pkg_type=release_version"
        + "&pc_version=3.9.0&region=CN&sys_region=CN&samantha_web=1&use-olympus-account=1"
        + "&aid=497858&real_aid=497858&device_id=" + did + "&web_id=" + did
        + "&tea_uuid=" + did + "&web_tab_id=" + did
    log("连接中(第 " + (attempt + 1) + " 次)")
    var sock = new Websocket(wsUrl, {
        "Cookie": cookie,
        "Origin": "https://www.doubao.com",
        "User-Agent": UA
    })
    ws = sock
    // 事件处理一律先认领自己这只 socket：旧 socket 的 close/error 迟到时别把新的干掉
    function mine() { return ws === sock }

    sock.on('open', function () {
        if (!mine()) return
        log("已连接")
        taskId = null; sessionReady = false
        if (!tx("StartTask", "{}", null)) return
    })

    sock.on('binary', function (buf) { if (!mine()) return; onFrame(buf) })

    sock.on('text', function (msg) {
        // 正常情况都是二进制帧；万一来了文本帧也记一下
        if (!mine()) return
        log("<- text " + String(msg).substring(0, 200))
    })

    sock.on('error', function (err, resp) {
        if (!mine()) return
        var body = ""
        try { if (resp != null && resp.text) body = String(resp.text()).substring(0, 160) } catch (e) { }
        ws = null; taskId = null; sessionReady = false
        if (cur == null) return
        fail("连接失败: " + err + (body ? " / " + body : ""))
    })

    sock.on('close', function (code, reason) {
        if (!mine()) return
        ws = null; taskId = null; sessionReady = false
        if (cur == null) return
        if (gotAudio) { succeed(); return }
        fail(lastErr || ("断开 code=" + code + " " + (reason || "")))
    })
}

function onFrame(buf) {
    var b = bufToArray(buf)
    var f = parseFrame(b)

    // 音频在 protobuf field 8（mp3 / wav / ogg_opus 都一样）。
    // 早先是满帧找 "OggS" magic —— 换成 mp3 就一个字节都收不到了。
    var chunk = (f[8] && f[8].len > 0) ? f[8] : null
    if (chunk == null) {
        for (var k in f) { if (f[k] && f[k].ogg) { chunk = f[k]; break } }
    }
    if (chunk != null) {
        if (callback == null) return
        if (!gotAudio) {
            log("开始收音频 (" + fmt + ")")
            // 头一块上验一次真身采样率：跟声明不一致就当场喊出来
            var got = sniffRate(b, chunk.off, chunk.len)
            if (got > 0) {
                rateChecked = got
                if (got !== sampleRate)
                    log("⚠️ 采样率对不上：实际解码输出 " + got + "Hz，插件变量写的是 " + sampleRate + "Hz"
                        + (fmt === "ogg_opus" ? "（opus 解码器恒定 48k，OpusHead 里那个 24k 是骗人的）" : "")
                        + " → 要么把 TTS 配置的采样率改成 " + got + "，要么把 format 换成 mp3")
                else
                    log("采样率自检通过: " + got + "Hz")
            }
        }
        gotAudio = true
        var seg = []
        for (var i = 0; i < chunk.len; i++) seg.push(b[chunk.off + i])
        callback.write(toU8(seg))
    }

    var ev = (f[4] && f[4].str) ? f[4].str : ""
    var code = (f[5] && f[5].num) ? f[5].num : 0
    var msg = (f[6] && f[6].str) ? f[6].str : ""
    if (ev && ev !== "TTSResponse" && ev !== "Pong") log("<- " + ev + " " + code + " " + msg)

    if (ev === "TaskStarted") {
        taskId = (f[1] && f[1].str) ? f[1].str : null
        sendSession()
    } else if (ev === "SessionStarted") {
        sessionReady = true
        sendTextFrame()
    } else if (ev === "TTSEnded") {
        if (gotAudio) {
            // 关键：念完必须把会话还给服务端（FinishSession），
            // 否则同一根连接上的下一句 StartSession 会被判 40100003 DuplicateStartSession
            // → 上层只看到超时和一句空错误 → UI 上显示 null，而且会"好一句坏一句"地循环。
            // 实测（一条连接连念 3 句）：不发=第2/3句全挂；发 FinishSession=3 句全过，服务端回 SessionFinished 20000000。
            try { ws.send(toU8(frameBytes("FinishSession", null, taskId))) } catch (e) { }
            succeed()
        } else { sessionReady = false; fail("TTSEnded 但没听到音频 (code=" + code + " " + msg + ")") }
    } else if (ev === "SessionFinished") {
        // 会话已释放，连接可以继续复用
    } else if (ev === "TaskFailed" || ev === "SessionFailed" || ev === "TTSSynthesisFailed") {
        // 40100003 = DuplicateStartSession：服务端还留着上一个会话。
        // 不把错甩给上层（那就是用户看到的 null），而是自己重连一次、在同一个请求里接着干。
        if (code === 40100003 && cur != null && sessRetry < 2) {
            sessRetry++
            log("会话没放掉（DuplicateStartSession），第 " + sessRetry + " 次重连重试，不报错给上层")
            try { if (ws != null) ws.cancel() } catch (e) { }
            ws = null; wsUrl = null; taskId = null; sessionReady = false
            connect(0)
            return
        }
        lastErr = ev + ": " + msg + " code=" + code
        sessionReady = false
        if (gotAudio) succeed(); else fail(lastErr)
    }
}

function tx(method, payload, task) {
    if (ws == null) { fail("socket 没了"); return false }
    var ok = false
    try { ok = ws.send(toU8(frameBytes(method, payload, task))) } catch (e) { ok = false }
    if (!ok) { fail("发送 " + method + " 失败（连接可能已断）"); return false }
    return true
}

function sendSession() {
    var rate = 1, pitch = 0
    if (mapRate) {
        if (cur.rate > 0) { rate = cur.rate / 50; if (rate < 0.5) rate = 0.5; if (rate > 2) rate = 2 }
        if (cur.pitch > 0) { pitch = (cur.pitch - 50) / 50; if (pitch < -1) pitch = -1; if (pitch > 1) pitch = 1 }
    }
    var cfg = {
        request_type: 5,          // 5 = TEXT_TTS（念我给的文本；4 是念会话消息，那条不带文本）
        tts: {
            speaker: cur.speaker,
            audio_config: { bit_rate: 32000, format: fmt, sample_rate: sampleRate },
            extra: { post_process: { pitch: pitch, speech_rate: rate } }
        }
    }
    // 语气指令：必须挂在 tts 这一层（挂 tts.extra 下服务端直接忽略）
    if (cur.toneText) cfg.tts.context_texts = [cur.toneText]
    log("StartSession speaker=[" + cur.speaker + "] rate=" + rate + " pitch=" + pitch
        + (cur.toneText ? " tone=[" + cur.toneText.substring(0, 40) + "]" : ""))
    tx("StartSession", JSON.stringify(cfg), taskId)
}

function sendTextFrame() {
    log("发文本 len=" + cur.text.length)
    if (!tx("BidirectionalTTS", JSON.stringify({ text: cur.text }), taskId)) return
    if (!tx("EndTTS", null, taskId)) return
    tx("Ping", "{}", taskId)   // 顺手心跳，服务端 pong 超时 12 秒
}

// 如果连接还在，就复用连接、但**每次都重新起 session**
// （服务端念完一句常把会话收掉；复用旧 session 会石沉大海、一个字节都不回，
//   上层就只看到超时和一句空错误 → UI 上显示 null）
function reuseOrConnect() {
    if (ws != null && taskId != null) { sessionReady = false; sendSession(); return }
    connect(0)
}

// ---------------------------------------------------------------- 音色列表
let locales = []
let voices = []
let voicesLoaded = false

function loadVoiceList() {
    if (voicesLoaded) return
    check()
    var did = id()
    var url = 'https://www.doubao.com/alice/user_voice/recommend?language=zh&browser_language=zh-CN&mode=0&device_platform=web&aid=497858&real_aid=497858&pkg_type=release_version&device_id=' + did + '&tea_uuid=' + did + '&web_id=' + did + '&is_new_user=0&region=CN&sys_region=CN&use-olympus-account=1&samantha_web=1&version_code=20800&pc_version=3.9.0'
    var headers = { "Cookie": cookie, "User-Agent": UA }

    function load(type, tab) {
        function verify(d) { if (d.code != 0) throw '获取失败(请尝试清缓存): ' + d.msg }
        var filename = 'voices_' + type + '_' + tab + '.json'
        var data = null
        if (fs.exists(filename)) {
            data = JSON.parse(fs.readText(filename)); verify(data)
        } else {
            var body = '{"page_index":1,"page_size":200,"recommend_type":' + type + ',"tab_key": "' + tab + '"}'
            var txt = http.post(url, body, headers).text()
            data = JSON.parse(txt); verify(data)
            fs.writeFile(filename, txt)
        }
        data.data.ugc_voice_list.forEach(function (v) {
            voices.push(v)
            if (locales.indexOf(v.language_code) < 0) locales.push(v.language_code)
        })
    }

    load(1, "")
    load(10, "female")
    load(10, "male")
    load(10, "characters")
    load(10, "accent")
    voicesLoaded = true
    log("音色列表已加载: " + voices.length + " 个")
}

// 没有指定音色时，自动挑一个（插件编辑器里的"测试"就是不带音色的）
function pickSpeaker() {
    if (defaultSpeaker) return defaultSpeaker
    try {
        if (!voicesLoaded) loadVoiceList()
        if (voices.length > 0) {
            var v = voices[0]
            log("没指定音色，自动挑: " + v.name + " (" + v.style_id + ")")
            return String(v.style_id)
        }
    } catch (e) { log("自动挑音色失败: " + e) }
    return ""
}

// ---------------------------------------------------------------- 语气
// ⚠️ 这是本插件里唯一真正能改「语气」的入口，字段是 StartSession config 里的
//    tts.context_texts —— 也就是火山 TTS 2.0 那套 voice instruction。
//
// 怎么证出来的（细节见 README §9）：同一条连接里 ABAB 交替跑，只用音频特征当尺子
// （md5 没用：同一请求两次的字节就不一样，但特征极稳）。
//   base（6 次）         F0 228~247Hz   时长 2.90s   能量 0.167~0.184
//   愤怒  指令           F0 312Hz       ↑30%
//   耳语  指令           F0 193Hz       时长 3.46s(+19%)  能量 0.067(-61%)
//   悲伤  指令           F0 209Hz       时长 3.46s        能量 0.103(-41%)
//   温柔  指令(中文)     F0 240Hz       时长 3.67s(+26%)  能量 0.125(-28%)
// 两个负例把这个结论钉死了：
//   ① context_texts=[]      → 与 base 逐项一致（231 / 2.904 / 0.167）
//   ② context_texts=["hello world"] → 也一致（228 / 2.688 / 0.184）
//   说明不是"带上这个字段就变声"，是服务端真的解析了指令语义。
// 正例对照：post_process.pitch=6 → F0 287Hz，证明尺子本身有分辨力。
//
// ⚠️ 位置放错就完全无效：tts.extra.context_texts 塞进去服务端一声不吭地忽略
//    （实测情绪指令放那儿全是 base 数值）；必须是 tts.context_texts。
// ⚠️ 火山文档说 context_texts 要 model=seed-tts-2.0-expressive，但网页版这条链路
//    实测不写 model 也生效（只加 model 不写指令则完全无变化）。
var TONES = [
    { key: "", zh: "默认（不加指令）", txt: "" },
    { key: "angry", zh: "愤怒 / 咆哮", txt: "Can you speak in a very angry, shouting tone?" },
    { key: "gentle", zh: "温柔 / 舒缓", txt: "Can you speak in a gentle, soft and tender tone?" },
    { key: "whisper", zh: "耳语 / 气声", txt: "Can you speak in a soft, quiet whisper?" },
    { key: "sad", zh: "悲伤 / 低落", txt: "Can you speak in a very sad, sorrowful tone?" },
    { key: "happy", zh: "开心 / 雀跃", txt: "Can you speak in a happy, cheerful and lively tone?" },
    { key: "cute", zh: "撒娇 / 甜软", txt: "Can you speak in a cute, sweet and coquettish tone?" },
    { key: "serious", zh: "严肃 / 沉稳", txt: "Can you speak in a serious, calm and steady tone?" },
    { key: "excited", zh: "激动 / 高昂", txt: "Can you speak in an excited and energetic tone?" },
    { key: "narrator", zh: "旁白 / 讲故事", txt: "Can you read it in a calm narration tone, like telling a story?" }
]
var toneSpinner = null

// 优先级：插件变量 tone_text（自己写指令）> 朗读配置界面选的语气 > 不加指令
function pickTone() {
    var custom = S(ttsrv.userVars['tone_text'])
    custom = custom.replace(/^\s+|\s+$/g, '')
    if (custom) return custom
    var key = ""
    try { key = S(ttsrv.tts.data['tone']) } catch (e) { }
    for (var i = 0; i < TONES.length; i++) if (TONES[i].key === key) return TONES[i].txt
    return ""
}

let EditorJS = {
    // 必须跟 TTS 配置里的「采样率」一致；实测过音频真身就是这个值
    "getAudioSampleRate": function (locale, voice) { return sampleRate },

    "getLocales": function () { return locales },

    "getVoices": function (locale) {
        var mm = new Map()
        voices.forEach(function (v) {
            var tag = v.tag_list.map(function (t) { return t.tag_value }).join("|")
            mm[v.style_id] = { name: v.name + " " + tag, iconUrl: v.icon.url }
        });
        return mm
    },

    "onLoadData": function () { loadVoiceList() },

    // 朗读配置界面上的「语气」下拉。
    // 值存进 ttsrv.tts.data['tone']（每套 TTS 配置各存各的），朗读时由 pickTone() 取回。
    "onLoadUI": function (ctx, linerLayout) {
        try {
            toneSpinner = JSpinner(ctx, "语气 / tone")
            var items = []
            TONES.forEach(function (t) { items.push(Item(t.zh, t.key)) })
            toneSpinner.items = items
            var nowKey = ""
            try { nowKey = S(ttsrv.tts.data['tone']) } catch (e) { }
            var pos = 0
            for (var i = 0; i < TONES.length; i++) if (TONES[i].key === nowKey) pos = i
            toneSpinner.selectedPosition = pos
            toneSpinner.setOnItemSelected(function (spinner, p, item) {
                try { ttsrv.tts.data['tone'] = "" + item.value } catch (e) { }
            })
            linerLayout.addView(toneSpinner)
            ttsrv.setMargins(toneSpinner, 2, 4, 0, 0)
        } catch (e) { log("语气控件挂载失败(new JSpinner 不可用?): " + e) }
    },
    "onVoiceChanged": function (locale, voiceCode) { },
}