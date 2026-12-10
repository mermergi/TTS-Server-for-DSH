/*
 * GPT-SoVITS（自托管）TTS 引擎插件
 *
 * 主接口：POST {endpoint}/tts        —— api_v2.py，推荐
 * 兼容旧接口：POST {endpoint}/        —— 旧 api.py
 *
 * 参考音频不上传：ref_audio_path 是 GPT-SoVITS 服务端能读到的路径或 URL。
 * 音色可以在「音色配置」变量里列，也可以用音色页的克隆入口登记服务端路径/URL。
 */

var DEFAULT_ENDPOINT = 'http://127.0.0.1:9880';
var VOICE_FILE = 'gpt-sovits-voices.json';
var VOICES_TABLE = null;
var LAST_GPT = '';
var LAST_SOVITS = '';

// ───────────────────────── 小工具 ─────────────────────────

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function apiRoot() {
    var ep = userVar('endpoint');
    if (ep.length === 0) ep = DEFAULT_ENDPOINT;
    return ep.replace(/\/+$/, '');
}

function isV2() {
    return userVar('api').toLowerCase() !== 'v1';
}

function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
}

function toNum(raw, fallback) {
    var n = parseFloat(raw);
    return isNaN(n) ? fallback : n;
}

function toSpeed(rate) {
    var n = parseFloat(rate);
    if (isNaN(n) || n <= 0) n = 50;
    return Math.round(clamp(n / 50, 0.5, 2.0) * 100) / 100;
}

function hash36(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = (h * 16777619) >>> 0;
    }
    return h.toString(36);
}

function parseApiError(text, fallback) {
    try {
        var o = JSON.parse(text);
        var msg = String(o.message || o.detail || '').substring(0, 200);
        var ex = String(o.Exception || '').substring(0, 160);
        if (msg.length > 0) return fallback + '：' + msg + (ex.length > 0 ? '（' + ex + '）' : '');
    } catch (e) { }
    return fallback + '：' + String(text).substring(0, 300);
}

function readText(ins) {
    var r = new java.io.BufferedReader(new java.io.InputStreamReader(ins, 'UTF-8'));
    var out = '';
    var line;
    while ((line = r.readLine()) !== null) out += line + '\n';
    r.close();
    return out;
}

/** 逐字节读；rhino 与 Node shim 的 InputStream 都只保证 read() 单参数可用。 */
function readBytes(ins) {
    var out = [];
    var b;
    while ((b = ins.read()) !== -1) {
        out.push(b & 0xff);
        if (out.length > 64 * 1024 * 1024) throw 'GPT-SoVITS 返回的音频过大';
    }
    ins.close();
    return out;
}

/** Rhino 要 Java byte[]；Node shim 的 callback.write 要 Uint8Array。 */
function toBytes(list) {
    if (typeof java !== 'undefined' && java && java.lang && java.lang.reflect) {
        var arr = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, list.length);
        for (var i = 0; i < list.length; i++) arr[i] = (list[i] << 24) >> 24;
        return arr;
    }
    return new Uint8Array(list);
}

function postAudio(path, body) {
    var conn = new java.net.URL(apiRoot() + path).openConnection();
    conn.setRequestMethod('POST');
    conn.setDoOutput(true);
    conn.setConnectTimeout(15000);
    conn.setReadTimeout(300000);
    conn.setRequestProperty('Content-Type', 'application/json');

    var w = new java.io.OutputStreamWriter(conn.getOutputStream(), 'UTF-8');
    w.write(JSON.stringify(body));
    w.flush();
    w.close();

    var code = conn.getResponseCode();
    var ins = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
    if (code < 200 || code >= 300) {
        var err = ins === null ? '' : readText(ins);
        throw parseApiError(err, 'GPT-SoVITS HTTP ' + code);
    }
    if (ins === null) throw 'GPT-SoVITS 没有返回音频';
    return toBytes(readBytes(ins));
}

function getJson(path) {
    var conn = new java.net.URL(apiRoot() + path).openConnection();
    conn.setRequestMethod('GET');
    conn.setConnectTimeout(15000);
    conn.setReadTimeout(30000);
    var code = conn.getResponseCode();
    var ins = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
    var text = ins === null ? '' : readText(ins);
    if (code < 200 || code >= 300) throw parseApiError(text, 'GPT-SoVITS HTTP ' + code);
    try {
        return JSON.parse(text);
    } catch (e) {
        throw 'GPT-SoVITS 返回的不是 JSON：' + text.substring(0, 200);
    }
}

function enc(value) {
    return java.net.URLEncoder.encode(String(value), 'UTF-8');
}

/** 权重热切换只在 v2 接口上做；同一路径不重复切。 */
function switchWeights(gpt, sovits) {
    if (!isV2()) return;
    if (gpt.length > 0 && gpt !== LAST_GPT) {
        getJson('/set_gpt_weights?weights_path=' + enc(gpt));
        LAST_GPT = gpt;
    }
    if (sovits.length > 0 && sovits !== LAST_SOVITS) {
        getJson('/set_sovits_weights?weights_path=' + enc(sovits));
        LAST_SOVITS = sovits;
    }
}

// ───────────────────────── 音色 ─────────────────────────

function loadTable(file, cache) {
    if (cache !== null) return cache;
    var out = {};
    if (typeof fs !== 'undefined' && fs && typeof fs.readText === 'function') {
        try {
            var parsed = JSON.parse(fs.readText(file));
            if (parsed && typeof parsed === 'object') {
                for (var k in parsed) if (hasOwn(parsed, k)) out[k] = parsed[k];
            }
        } catch (e) { }
    }
    return out;
}

function saveTable(file, table) {
    if (typeof fs !== 'undefined' && fs && typeof fs.writeText === 'function') {
        try { fs.writeText(file, JSON.stringify(table)); } catch (e) { }
    }
}

function pick(obj, keys) {
    for (var i = 0; i < keys.length; i++) {
        var v = obj[keys[i]];
        if (v !== undefined && v !== null) return String(v);
    }
    return '';
}

function normalizeDef(value) {
    if (typeof value === 'string') return { path: value, prompt: '', promptLang: '', textLang: '', gpt: '', sovits: '' };
    if (!value || typeof value !== 'object') return { path: '', prompt: '', promptLang: '', textLang: '', gpt: '', sovits: '' };
    return {
        path: pick(value, ['path', 'ref_audio_path', 'ref_wav_path', 'url']),
        prompt: pick(value, ['prompt', 'prompt_text']),
        promptLang: pick(value, ['promptLang', 'prompt_lang', 'prompt_language']),
        textLang: pick(value, ['textLang', 'text_lang', 'text_language']),
        gpt: pick(value, ['gpt', 'gpt_weights', 'gpt_path']),
        sovits: pick(value, ['sovits', 'sovits_weights', 'sovits_path'])
    };
}

/**
 * 音色配置两种写法：
 *   JSON 对象：{"名字":{"path":"refs/a.wav","prompt_text":"...","prompt_lang":"zh"}}
 *   分号文本：名字=路径|参考文本|参考语种|合成语种|GPT权重|SoVITS权重; 名字2=...
 */
function parseVoiceVar(raw) {
    var out = {};
    var text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (text.length === 0) return out;
    if (text.charAt(0) === '{') {
        var obj = JSON.parse(text);
        for (var k in obj) if (hasOwn(obj, k)) out[k] = normalizeDef(obj[k]);
        return out;
    }
    var recs = text.split(';');
    for (var i = 0; i < recs.length; i++) {
        var rec = recs[i].trim();
        if (rec.length === 0) continue;
        var eq = rec.indexOf('=');
        if (eq <= 0) continue;
        var name = rec.substring(0, eq).trim();
        var parts = rec.substring(eq + 1).split('|');
        out[name] = normalizeDef({
            path: parts[0] || '',
            prompt: parts[1] || '',
            promptLang: parts[2] || '',
            textLang: parts[3] || '',
            gpt: parts[4] || '',
            sovits: parts[5] || ''
        });
    }
    return out;
}

function loadVoices() {
    var out = {};
    try {
        out = parseVoiceVar(userVar('voices'));
    } catch (e) {
        throw '音色配置解析失败：' + String(e).substring(0, 200);
    }
    var table = loadTable(VOICE_FILE, VOICES_TABLE);
    for (var k in table) if (hasOwn(table, k)) out[k] = normalizeDef(table[k]);
    return out;
}

function field(def, key, fallback) {
    var v = def && def[key] ? String(def[key]) : '';
    return v.length > 0 ? v : fallback;
}

function resolveVoice(name) {
    var defs = loadVoices();
    var def = null;
    if (name.length > 0 && hasOwn(defs, name)) def = defs[name];
    else if (name.length > 0) def = { path: name, prompt: '', promptLang: '', textLang: '', gpt: '', sovits: '' };
    else if (hasOwn(defs, 'default')) def = defs['default'];

    var path = field(def, 'path', userVar('ref_audio_path'));
    if (path.length === 0) {
        throw '请先在插件配置里填「参考音频路径」，或在「音色配置」里登记音色（路径为 GPT-SoVITS 服务端能读到的路径/URL）';
    }
    return {
        path: path,
        prompt: field(def, 'prompt', userVar('prompt_text')),
        promptLang: field(def, 'promptLang', userVar('prompt_lang') || 'zh'),
        textLang: field(def, 'textLang', userVar('text_lang') || 'auto'),
        gpt: field(def, 'gpt', userVar('gpt_weights')),
        sovits: field(def, 'sovits', userVar('sovits_weights'))
    };
}

// ───────────────────────── 合成 ─────────────────────────

function synth(text, voice, req) {
    var v = resolveVoice(voice);
    var speed = toSpeed(req && req.rate);
    var topK = toIntVar('top_k', 15);
    var topP = toNum(userVar('top_p'), 1);
    var temp = toNum(userVar('temperature'), 1);
    var body;

    if (isV2()) {
        switchWeights(v.gpt, v.sovits);
        body = {
            text: text,
            text_lang: v.textLang,
            ref_audio_path: v.path,
            aux_ref_audio_paths: [],
            prompt_text: v.prompt,
            prompt_lang: v.promptLang,
            top_k: topK,
            top_p: topP,
            temperature: temp,
            text_split_method: userVar('text_split_method') || 'cut5',
            speed_factor: speed,
            seed: -1,
            media_type: 'wav',
            streaming_mode: false,
            parallel_infer: true,
            repetition_penalty: 1.35
        };
        return postAudio('/tts', body);
    }

    body = {
        text: text,
        text_language: v.textLang === 'auto' ? 'zh' : v.textLang,
        refer_wav_path: v.path,
        prompt_text: v.prompt,
        prompt_language: v.promptLang,
        top_k: topK,
        top_p: topP,
        temperature: temp,
        speed: speed
    };
    return postAudio('/', body);
}

function toIntVar(name, fallback) {
    var n = parseInt(userVar(name), 10);
    return isNaN(n) ? fallback : n;
}

var PluginJS = {
    'name': 'GPT-SoVITS（本地部署）',
    'id': 'mermergi.tts.gptsovits.local',
    'author': 'tts-relay',
    'description': '自托管 GPT-SoVITS：api_v2.py /tts（兼容旧 api.py），服务端参考音频路径、模型热切换、语速映射',
    'version': 1,
    'vars': {
        endpoint: {
            label: '服务地址',
            hint: '可选。api_v2.py 的根地址，留空用 http://127.0.0.1:9880',
            binding: 'user_input',
            required: false,
            default: 'http://127.0.0.1:9880'
        },
        api: {
            label: '接口版本',
            hint: '可选。v2 = api_v2.py（/tts）；v1 = 旧 api.py（/）',
            binding: 'user_input',
            required: false,
            default: 'v2'
        },
        ref_audio_path: {
            label: '参考音频路径',
            hint: '可选。服务端能读到的 wav 路径或 URL；留空则必须在音色配置里逐条填',
            binding: 'user_input',
            required: false
        },
        prompt_text: {
            label: '参考文本',
            hint: '可选。参考音频的转写；v4 模型必填',
            binding: 'user_input',
            required: false
        },
        prompt_lang: {
            label: '参考语种',
            hint: '可选。zh/en/ja/ko/yue 等，默认 zh',
            binding: 'user_input',
            required: false,
            default: 'zh'
        },
        text_lang: {
            label: '合成语种',
            hint: '可选。v2 可用 auto/zh/en/ja/ko/yue；v1 用 zh/en/ja',
            binding: 'user_input',
            required: false,
            default: 'auto'
        },
        voices: {
            label: '音色配置',
            hint: '可选。名字=路径|参考文本|参考语种|合成语种|GPT权重|SoVITS权重；多条用分号隔开，也可填 JSON 对象',
            binding: 'user_input',
            required: false
        },
        gpt_weights: {
            label: 'GPT 权重路径',
            hint: '可选。服务端 .ckpt 路径；音色配置里的值优先，留空不切换',
            binding: 'user_input',
            required: false
        },
        sovits_weights: {
            label: 'SoVITS 权重路径',
            hint: '可选。服务端 .pth 路径；音色配置里的值优先，留空不切换',
            binding: 'user_input',
            required: false
        },
        top_k: {
            label: 'top_k',
            hint: '可选。GPT 采样参数，默认 15',
            binding: 'user_input',
            required: false,
            default: '15'
        },
        top_p: {
            label: 'top_p',
            hint: '可选。GPT 采样参数，默认 1',
            binding: 'user_input',
            required: false,
            default: '1'
        },
        temperature: {
            label: 'temperature',
            hint: '可选。GPT 采样参数，默认 1',
            binding: 'user_input',
            required: false,
            default: '1'
        },
        text_split_method: {
            label: '分句方式',
            hint: '可选。默认 cut5',
            binding: 'user_input',
            required: false,
            default: 'cut5'
        },
        sample_rate: {
            label: '输出采样率',
            hint: '可选。v2=32000，v3=24000，v4=48000；只影响宿主解码，默认 32000',
            binding: 'user_input',
            required: false,
            default: '32000'
        }
    },

    'getAudioV2': function (req, callback) {
        var text = String(req && req.text !== undefined && req.text !== null ? req.text : '').trim();
        if (text.length === 0) throw '空文本，不合成';
        var voice = String(req && req.voice !== undefined && req.voice !== null ? req.voice : '').trim();
        var bytes = synth(text, voice, req || {});
        if (bytes === null || bytes.length < 100) throw 'GPT-SoVITS 音频为空';
        callback.write(bytes);
        callback.close();
    }
};

var EditorJS = {
    'getAudioSampleRate': function () {
        return toIntVar('sample_rate', 32000);
    },

    'getLocales': function () {
        var out = new java.util.LinkedHashMap();
        out.put('zh-CN', '中文');
        out.put('en-US', 'English');
        return out;
    },

    'getVoices': function (locale) {
        var out = {};
        var defs = loadVoices();
        for (var name in defs) {
            if (hasOwn(defs, name)) out[name] = name;
        }
        if (userVar('ref_audio_path').length > 0 && !hasOwn(out, 'default')) {
            out['default'] = 'default';
        }
        return out;
    },

    /**
     * 音色页入口：requests = [{ url, name, dedupeKey?, lang? }]。
     * 宿主会把 http(s) 链接下载成 data URI，但 dedupeKey 保留原链接；
     * 这里优先用原链接（v4 fork 支持 URL），否则用服务端路径。
     * data URI 无法交给官方 api_v2.py，直接报错。
     */
    'cloneVoices': function (requests) {
        var table = loadTable(VOICE_FILE, VOICES_TABLE);
        var out = [];
        var reqs = requests || [];
        for (var i = 0; i < reqs.length; i++) {
            var r = reqs[i] || {};
            var url = String(r.url || '').trim();
            var dedupe = String(r.dedupeKey || '').trim() || url;
            var name = String(r.name || '').trim();
            try {
                var source = '';
                if (/^https?:\/\//i.test(dedupe)) source = dedupe;
                else if (/^https?:\/\//i.test(url)) source = url;
                else if (url.length > 0 && url.indexOf('data:') !== 0) source = url;
                if (source.length === 0) {
                    throw 'GPT-SoVITS 需要服务端可访问的参考音频路径或 URL；data URI 无法直接读取，请在音色配置里填服务端路径';
                }
                var hit = '';
                for (var k in table) {
                    if (hasOwn(table, k) && table[k] && table[k].path === source) { hit = k; break; }
                }
                if (hit.length > 0) {
                    out.push({ id: hit, name: name.length > 0 ? name : hit, created: false });
                    continue;
                }
                if (name.length === 0) name = '音色-' + hash36(source).substring(0, 8);
                table[name] = {
                    path: source,
                    prompt: String(r.promptText || ''),
                    promptLang: String(r.lang || ''),
                    textLang: '',
                    gpt: '',
                    sovits: ''
                };
                saveTable(VOICE_FILE, table);
                VOICES_TABLE = table;
                out.push({ id: name, name: name, created: true });
            } catch (e) {
                out.push({ error: String(typeof e === 'object' && e !== null && e.message ? e.message : e) });
            }
        }
        return out;
    },

    'onLoadData': function () { loadTable(VOICE_FILE, VOICES_TABLE); },
    'onVoiceChanged': function (locale, voice) { }
};
