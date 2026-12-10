/*
 * 小米 MiMo V2.5 TTS —— Xiaomi MiMo 开放平台语音合成插件（OpenAI 兼容接口）
 *
 * 接口：POST https://api.xiaomimimo.com/v1/chat/completions
 * 文档：https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5
 *
 * 三个模型：
 *   mimo-v2.5-tts            预置音色（冰糖/茉莉/苏打/白桦/Mia/Chloe/Milo/Dean）
 *   mimo-v2.5-tts-voicedesign  文本描述设计音色（user 消息 = 音色描述）
 *   mimo-v2.5-tts-voiceclone   音频样本复刻（audio.voice = data URI，服务端不存音色）
 *
 * 复刻是无状态的：参考音频每次请求都要带。插件把「克隆音色名 → 参考
 * 音频 data URI」存在引擎私有文件里（DSH 宿主落盘，跨重启保留）。
 * 合成正文必须放在 role=assistant 的消息里；role=user 放风格指令（不朗读）。
 */

var BASE = 'https://api.xiaomimimo.com';
var MODEL_PRESET = 'mimo-v2.5-tts';
var MODEL_DESIGN = 'mimo-v2.5-tts-voicedesign';
var MODEL_CLONE = 'mimo-v2.5-tts-voiceclone';
var SAMPLE_RATE = 24000;   // wav 输出固定 24kHz 单声道 16bit

/* 预置音色（名称即 voice id，直接填 audio.voice） */
var PRESET_VOICES = ['mimo_default', '冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean'];
var PRESET_LABELS = {
    'mimo_default': 'MiMo-默认',
    '冰糖': '冰糖（中文·女）',
    '茉莉': '茉莉（中文·女）',
    '苏打': '苏打（中文·男）',
    '白桦': '白桦（中文·男）',
    'Mia': 'Mia（英文·女）',
    'Chloe': 'Chloe（英文·女）',
    'Milo': 'Milo（英文·男）',
    'Dean': 'Dean（英文·男）'
};

var DESIGN_VOICE_ID = 'voice-design';

/* 克隆/设计音色表：名字 → 参考音频 data URI / 音色描述。
 * MiMo 的复刻与设计都是无状态的（每次请求都要带样本或描述），
 * 插件把它们存成本地表，宿主落盘，跨重启保留。 */
var CLONE_FILE = 'mimo-clones.json';
var CLONES = null;
var DESIGN_FILE = 'mimo-designs.json';
var DESIGNS = null;

// ───────────────────────── 小工具 ─────────────────────────

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function saveTable(file, table) {
    if (typeof fs !== 'undefined' && fs && typeof fs.writeText === 'function') {
        try { fs.writeText(file, JSON.stringify(table)) } catch (e) { }
    }
}

function loadTable(file, cache) {
    if (cache !== null) return cache;
    var out = {};
    if (typeof fs !== 'undefined' && fs && typeof fs.readText === 'function') {
        try {
            var parsed = JSON.parse(fs.readText(file));
            if (parsed && typeof parsed === 'object') {
                for (var k in parsed) {
                    if (Object.prototype.hasOwnProperty.call(parsed, k)) out[k] = String(parsed[k]);
                }
            }
        } catch (e) { /* 没存过就当空表 */ }
    }
    return out;
}

function loadClones() {
    CLONES = loadTable(CLONE_FILE, CLONES);
    return CLONES;
}

function loadDesigns() {
    DESIGNS = loadTable(DESIGN_FILE, DESIGNS);
    return DESIGNS;
}

function hash36(text) {
    var h = 0;
    for (var i = 0; i < text.length; i++) h = ((h * 131) + text.charCodeAt(i)) >>> 0;
    return h.toString(36);
}

function readAll(ins) {
    var r = new java.io.BufferedReader(new java.io.InputStreamReader(ins, 'UTF-8'));
    var text = '';
    var line;
    while ((line = r.readLine()) !== null) text += line;
    r.close();
    return text;
}

/** POST JSON 到 MiMo 开放接口，返回解析好的对象；非 2xx 把服务端原话带出来。 */
function postJson(body, apikey, readTimeoutMs) {
    var root = userVar('endpoint').replace(/\/+$/, '');
    if (root.length === 0) root = BASE + '/v1';
    var url = root + '/chat/completions';

    var conn = new java.net.URL(url).openConnection();
    conn.setRequestMethod('POST');
    conn.setDoOutput(true);
    conn.setConnectTimeout(15000);
    conn.setReadTimeout(readTimeoutMs || 120000);
    conn.setRequestProperty('api-key', apikey);
    conn.setRequestProperty('Content-Type', 'application/json');

    var os = conn.getOutputStream();
    var w = new java.io.OutputStreamWriter(os, 'UTF-8');
    w.write(JSON.stringify(body));
    w.flush();
    w.close();

    var code = conn.getResponseCode();
    var ins = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
    var text = (ins === null) ? '' : readAll(ins);
    if (code < 200 || code >= 300) {
        throw 'MiMo HTTP ' + code + '：' + (text.length > 300 ? text.substring(0, 300) : text);
    }
    try {
        return JSON.parse(text);
    } catch (e) {
        throw 'MiMo 返回的不是 JSON：' + text.substring(0, 200);
    }
}

function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
}

/* 宿主传进来的档位是「50 = 正常」。MiMo 没有数值参数，折进风格指令。 */
function toRate(x) {
    var n = parseFloat(x);
    if (isNaN(n) || n <= 0) n = 50;
    return clamp(n / 50, 0.5, 2.0);
}

function rateHint(rate) {
    if (rate <= 0.85) return '语速明显放慢';
    if (rate <= 0.9) return '语速放慢一些';
    if (rate >= 1.2) return '语速明显加快';
    if (rate >= 1.1) return '语速加快一些';
    return '';
}

/**
 * 组一次合成请求。voiceKind: 'preset' | 'design' | 'clone'。
 * 返回 base64 音频字符串（choices[0].message.audio.data）。
 */
function synth(text, apikey, kind, voiceOrDesign, instruction, model, audioExtra) {
    var userContent = instruction;
    var messages = [];
    if (userContent.length > 0) messages.push({ role: 'user', content: userContent });
    messages.push({ role: 'assistant', content: text });

    var audio = audioExtra || {};
    audio.format = 'wav';
    if (voiceOrDesign.length > 0) audio.voice = voiceOrDesign;

    var body = { model: model, messages: messages, audio: audio };
    var resp = postJson(body, apikey, 180000);

    var data = '';
    try {
        data = String(resp.choices[0].message.audio.data || '');
    } catch (e) { data = ''; }
    if (data.length === 0) {
        var detail = JSON.stringify(resp);
        throw 'MiMo 没返回音频：' + (detail.length > 300 ? detail.substring(0, 300) : detail);
    }
    return data;
}

// ───────────────────────── 合成 ─────────────────────────

var PluginJS = {
    'name': '小米 MiMo V2.5 TTS',
    'id': 'mermergi.tts.mimo.v25tts',
    'author': 'tts-relay',
    'description': '小米 MiMo 开放平台：预置精品音色、文本设计音色、音频样本复刻（参考音频随请求内联，插件本地保存克隆表）；支持风格指令与音频标签',
    'version': 1,
    'vars': {
        apikey: {
            label: 'API 密钥',
            hint: '小米 MiMo 开放平台（platform.xiaomimimo.com）控制台创建，TTS 系列限时免费',
            loginUrl: 'https://platform.xiaomimimo.com',
            loginDesc: '在 MiMo 开放平台控制台创建 API Key 后填到这里',
            binding: 'user_input',
            required: true
        },
        endpoint: {
            label: '接口域名',
            hint: '可选。完整根地址（含 /v1），留空用默认值',
            binding: 'user_input',
            required: false,
            default: 'https://api.xiaomimimo.com/v1'
        },
        style: {
            label: '风格指令',
            hint: '可选。自然语言控制语气情绪，例如「用轻快上扬的语调，带点小骄傲」，不会出现在语音里',
            binding: 'user_input',
            required: false
        }
    },

    'getAudioV2': function (req, callback) {
        var apikey = userVar('apikey');
        if (apikey.length === 0) throw '请先在插件配置里填「API 密钥」（MiMo 开放平台 platform.xiaomimimo.com）';
        var text = String(req.text === undefined || req.text === null ? '' : req.text).trim();
        if (text.length === 0) throw '空文本，不合成';

        var voice = String(req.voice === undefined || req.voice === null ? '' : req.voice).trim();
        var instruction = userVar('style');
        var hint = rateHint(toRate(req.rate));
        if (hint.length > 0) instruction = instruction.length > 0 ? instruction + '；' + hint : hint;

        var clones = loadClones();
        var designs = loadDesigns();
        var data;

        if (voice.indexOf('data:') === 0) {
            // 直接给了参考音频 data URI：无状态复刻
            data = synth(text, apikey, 'clone', voice, instruction, MODEL_CLONE, null);
        } else if (Object.prototype.hasOwnProperty.call(clones, voice)) {
            data = synth(text, apikey, 'clone', clones[voice], instruction, MODEL_CLONE, null);
        } else if (voice === DESIGN_VOICE_ID || Object.prototype.hasOwnProperty.call(designs, voice)) {
            // 音色设计：描述当 user 消息（必填），不传 audio.voice
            var desc = Object.prototype.hasOwnProperty.call(designs, voice) ? designs[voice] : '';
            if (desc.length === 0) throw '音色设计需要描述（在音色选择页「设计」入口创建）';
            data = synth(text, apikey, 'design', '', desc, MODEL_DESIGN, { optimize_text_preview: false });
        } else if (voice.length === 0) {
            data = synth(text, apikey, 'preset', 'mimo_default', instruction, MODEL_PRESET, null);
        } else {
            data = synth(text, apikey, 'preset', voice, instruction, MODEL_PRESET, null);
        }

        var bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
        if (bytes === null || bytes.length < 100) throw 'MiMo 音频解码失败';
        callback.write(bytes);
        callback.close();
    }
};

// ───────────────────────── 界面 ─────────────────────────

var EditorJS = {
    'getAudioSampleRate': function (locale, voice) {
        return SAMPLE_RATE;
    },

    'getLocales': function () {
        var m = new java.util.LinkedHashMap();
        m.put('zh-CN', '🇨🇳 中文');
        m.put('en-US', '🇺🇸 English');
        return m;
    },

    'getVoices': function (locale) {
        var out = {};
        for (var i = 0; i < PRESET_VOICES.length; i++) {
            var id = PRESET_VOICES[i];
            out[id] = PRESET_LABELS[id] || id;
        }
        var designs = loadDesigns();
        for (var dname in designs) {
            if (Object.prototype.hasOwnProperty.call(designs, dname)) {
                out[dname] = dname + '（设计）';
            }
        }
        var clones = loadClones();
        for (var name in clones) {
            if (Object.prototype.hasOwnProperty.call(clones, name)) {
                out[name] = name + '（克隆）';
            }
        }
        return out;
    },

    /** 音色克隆入口（DSH ttsrv-engine 面板驱动）：requests = [{ url, name, dedupeKey }]。
     * url 是 data URI（宿主已下载并规范化）或公网链接（这里兜底下载）。
     * MiMo 的复刻没有服务端音色 ID：插件本地存「名字 → 参考音频」表，
     * 同一段音频（按内容哈希）只存一份，重名覆盖。 */
    'cloneVoices': function (requests) {
        userVar('apikey'); // 克隆本身不调接口，但合成时要密钥，这里不拦
        var out = [];
        var reqs = requests || [];
        var clones = loadClones();
        var dirty = false;
        for (var i = 0; i < reqs.length; i++) {
            var r = reqs[i] || {};
            var url = String(r.url || '').trim();
            var name = String(r.name || '').trim();
            var dedupe = String(r.dedupeKey || url).trim();
            try {
                if (url.length === 0) throw '音频链接为空';
                // MiMo 只认 mp3/wav；宿主会把别的格式转成 wav data URI 再进来
                if (url.indexOf('http://') === 0 || url.indexOf('https://') === 0) {
                    var bytes = ttsrv.httpGetBytes(url);
                    if (bytes === null || bytes.length < 1024) throw '参考音频下载失败: ' + url.substring(0, 120);
                    url = 'data:audio/mpeg;base64,' + android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP);
                    dedupe = dedupe.length > 0 ? dedupe : url;
                }
                if (url.indexOf('data:') !== 0) throw '音频要 data URI 或 http(s) 链接: ' + url.substring(0, 120);

                // 同一段音频已经在表里 → 直接返回那条
                for (var existing in clones) {
                    if (clones[existing] === url) {
                        out.push({ id: existing, name: name.length > 0 ? name : existing, created: false });
                        url = '';
                        break;
                    }
                }
                if (url === '') continue;

                if (name.length === 0) name = '克隆-' + hash36(url).substring(0, 8);
                clones[name] = url;
                dirty = true;
                out.push({ id: name, name: name, created: true });
            } catch (e) {
                out.push({ error: String(typeof e === 'object' && e !== null && e.message ? e.message : e) });
            }
        }
        if (dirty) saveTable(CLONE_FILE, clones);
        return out;
    },

    /** 音色设计入口（与克隆同一套钩子约定）：requests = [{ name, description }]。
     * 设计同样是无状态的（描述随请求走），插件本地存「名字 → 描述」表；
     * 同一段描述只存一份，重名覆盖。 */
    'designVoices': function (requests) {
        var out = [];
        var reqs = requests || [];
        var designs = loadDesigns();
        var dirty = false;
        for (var i = 0; i < reqs.length; i++) {
            var r = reqs[i] || {};
            var description = String(r.description || '').trim();
            var name = String(r.name || '').trim();
            try {
                if (description.length === 0) throw '音色描述为空';
                var hit = '';
                for (var existing in designs) {
                    if (designs[existing] === description) { hit = existing; break; }
                }
                if (hit.length > 0) {
                    out.push({ id: hit, name: name.length > 0 ? name : hit, created: false });
                    continue;
                }
                if (name.length === 0) name = '设计-' + hash36(description).substring(0, 8);
                designs[name] = description;
                dirty = true;
                out.push({ id: name, name: name, created: true });
            } catch (e) {
                out.push({ error: String(typeof e === 'object' && e !== null && e.message ? e.message : e) });
            }
        }
        if (dirty) saveTable(DESIGN_FILE, designs);
        return out;
    },

    'onLoadData': function () {
        loadClones();
    },

    'onVoiceChanged': function (locale, voice) {
        // 插件没有需要跟着音色变的界面。
    }
};
