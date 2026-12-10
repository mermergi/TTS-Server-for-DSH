/*
 * CosyVoice 本地 FastAPI 引擎插件（DSH PC 宿主）
 *
 * 接口：POST {endpoint}/inference_zero_shot | /inference_cross_lingual
 *           /inference_instruct2 | /inference_sft | /inference_instruct
 * 请求是 multipart/form-data，参考音频走文件字段 prompt_wav。
 * 响应是裸 PCM s16le 单声道（没有 WAV 头），插件补 44 字节 WAV 头再交给宿主。
 * v1=22050 Hz，v2/v3=24000 Hz。只依赖宿主的 http / fs / ttsrv.userVars。
 */

var VOICE_FILE = 'cosyvoice-local-voices.json';
var LOCAL_VOICES = null;

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function root() {
    var ep = userVar('endpoint');
    if (ep.length === 0) ep = 'http://127.0.0.1:50000';
    return ep.replace(/\/+$/, '');
}

function toIntVar(name, fallback) {
    var n = parseInt(userVar(name), 10);
    return isNaN(n) ? fallback : n;
}

function hash36(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = (h * 16777619) >>> 0;
    }
    return h.toString(36);
}

function parseError(text, fallback) {
    try {
        var o = JSON.parse(text);
        var msg = o.detail || o.message || '';
        if (msg) return fallback + '：' + String(msg).substring(0, 250);
    } catch (e) { }
    return fallback + '：' + String(text).substring(0, 250);
}

function check(resp, fallback) {
    if (!resp) throw fallback + '：没有响应';
    if (resp.status < 200 || resp.status >= 300) throw parseError(resp.text(), fallback + ' HTTP ' + resp.status);
    return resp;
}

function utf8Bytes(str) {
    var out = [];
    var s = String(str);
    for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i);
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
        else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
            var c2 = s.charCodeAt(++i);
            var cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
            out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
        } else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return new Uint8Array(out);
}

function b64Bytes(text) {
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var s = String(text).replace(/[^A-Za-z0-9+/=]/g, '');
    var out = [];
    var acc = 0;
    var bits = 0;
    for (var i = 0; i < s.length; i++) {
        var ch = s.charAt(i);
        if (ch === '=') break;
        var idx = chars.indexOf(ch);
        if (idx < 0) continue;
        acc = (acc << 6) | idx;
        bits += 6;
        if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
    }
    return new Uint8Array(out);
}

function joinBytes(parts) {
    var len = 0;
    for (var i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len);
    var off = 0;
    for (var j = 0; j < parts.length; j++) { out.set(parts[j], off); off += parts[j].length; }
    return out;
}

function multipart(fields, files) {
    var boundary = '----ttsrv' + Date.now().toString(16) + Math.floor(Math.random() * 1048576).toString(16);
    var parts = [];
    for (var k in fields) {
        if (!hasOwn(fields, k)) continue;
        parts.push(utf8Bytes('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + fields[k] + '\r\n'));
    }
    for (var i = 0; i < files.length; i++) {
        var f = files[i];
        parts.push(utf8Bytes('--' + boundary + '\r\nContent-Disposition: form-data; name="' + f.name + '"; filename="' + f.filename + '"\r\nContent-Type: ' + f.mime + '\r\n\r\n'));
        parts.push(f.bytes);
        parts.push(utf8Bytes('\r\n'));
    }
    parts.push(utf8Bytes('--' + boundary + '--\r\n'));
    return { body: joinBytes(parts), type: 'multipart/form-data; boundary=' + boundary };
}

function audioFromVoice(voice) {
    var table = loadTable(VOICE_FILE, LOCAL_VOICES);
    var source = voice;
    if (hasOwn(table, voice)) source = String(table[voice].audio || '');
    if (source.length === 0) throw '音色 "' + voice + '" 没有参考音频，请在音色页重新克隆';
    var m = /^data:audio\/([^;]+);base64,([\s\S]*)$/.exec(source);
    if (!m) throw '参考音频必须是 data URI';
    return { mime: 'audio/' + m[1], bytes: b64Bytes(m[2]), promptText: hasOwn(table, voice) ? String(table[voice].promptText || '') : '' };
}

function wavHeader(dataLen, sampleRate) {
    var h = new Uint8Array(44);
    function text(off, s) { for (var i = 0; i < s.length; i++) h[off + i] = s.charCodeAt(i); }
    function u32(off, v) { h[off] = v & 255; h[off + 1] = (v >> 8) & 255; h[off + 2] = (v >> 16) & 255; h[off + 3] = (v >>> 24) & 255; }
    function u16(off, v) { h[off] = v & 255; h[off + 1] = (v >> 8) & 255; }
    text(0, 'RIFF'); u32(4, 36 + dataLen); text(8, 'WAVE'); text(12, 'fmt ');
    u32(16, 16); u16(20, 1); u16(22, 1); u32(24, sampleRate); u32(28, sampleRate * 2);
    u16(32, 2); u16(34, 16); text(36, 'data'); u32(40, dataLen);
    return h;
}

function loadTable(file, cache) {
    if (cache !== null) return cache;
    var out = {};
    try {
        var parsed = JSON.parse(fs.readText(file));
        if (parsed && typeof parsed === 'object') {
            for (var k in parsed) if (hasOwn(parsed, k)) out[k] = parsed[k];
        }
    } catch (e) { }
    return out;
}

function saveTable(file, table) {
    try { fs.writeText(file, JSON.stringify(table)); } catch (e) { }
}

function manualVoices() {
    var out = {};
    var parts = userVar('voice_ids').split(';');
    for (var i = 0; i < parts.length; i++) {
        var kv = parts[i].split('=');
        var id = kv.length >= 2 ? kv[0].trim() : parts[i].trim();
        var label = kv.length >= 2 ? kv.slice(1).join('=').trim() : parts[i].trim();
        if (id.length > 0) out[id] = label;
    }
    return out;
}

function synth(text, voice) {
    var mode = userVar('mode') || 'zero_shot';
    var fields = { tts_text: text };
    var files = [];

    if (mode === 'sft' || mode === 'instruct') {
        if (voice.length === 0) throw '当前模式需要用「默认音色」或音色名指定 spk_id';
        fields.spk_id = voice;
        if (mode === 'instruct') fields.instruct_text = userVar('instruct_text');
    } else {
        var audio = audioFromVoice(voice.length > 0 ? voice : userVar('default_voice'));
        files.push({ name: 'prompt_wav', filename: 'reference.wav', mime: audio.mime, bytes: audio.bytes });
        if (mode === 'zero_shot') fields.prompt_text = audio.promptText || userVar('prompt_text');
        else if (mode === 'instruct2') fields.instruct_text = userVar('instruct_text');
    }

    var form = multipart(fields, files);
    var endpoint = {
        zero_shot: '/inference_zero_shot',
        cross_lingual: '/inference_cross_lingual',
        instruct2: '/inference_instruct2',
        sft: '/inference_sft',
        instruct: '/inference_instruct'
    }[mode];
    if (!endpoint) throw '不支持的 CosyVoice 模式：' + mode;

    var resp = check(http.post(root() + endpoint, form.body, { 'Content-Type': form.type }), 'CosyVoice 合成');
    var pcm = resp.bytes();
    if (pcm === null || pcm.length < 100) throw 'CosyVoice 音频为空';
    return joinBytes([wavHeader(pcm.length, toIntVar('sample_rate', 24000)), pcm]);
}

var PluginJS = {
    'name': 'CosyVoice（本地部署）',
    'id': 'mermergi.tts.cosyvoice.local',
    'author': 'tts-relay',
    'description': 'CosyVoice 本地 FastAPI：zero-shot / 跨语种 / 指令模式，multipart 上传参考音频，裸 PCM 自动封 WAV',
    'version': 1,
    'vars': {
        endpoint: {
            label: '服务地址',
            hint: '可选。server.py 所在根地址，留空用 http://127.0.0.1:50000',
            binding: 'user_input',
            required: false,
            default: 'http://127.0.0.1:50000'
        },
        mode: {
            label: '推理模式',
            hint: '可选。zero_shot / cross_lingual / instruct2（v2/v3）/ sft / instruct（v1），默认 zero_shot',
            binding: 'user_input',
            required: false,
            default: 'zero_shot'
        },
        default_voice: {
            label: '默认音色',
            hint: '可选。克隆音色名，或 sft/instruct 模式下的 spk_id',
            binding: 'user_input',
            required: false
        },
        voice_ids: {
            label: '额外音色',
            hint: '可选。spk_id=显示名; 其它ID=名字；sft/instruct 模式用',
            binding: 'user_input',
            required: false
        },
        prompt_text: {
            label: '参考文本',
            hint: '可选。zero_shot 模式下参考音频的转写',
            binding: 'user_input',
            required: false
        },
        instruct_text: {
            label: '指令文本',
            hint: '可选。instruct / instruct2 模式的风格指令',
            binding: 'user_input',
            required: false
        },
        sample_rate: {
            label: '输出采样率',
            hint: '可选。v2/v3=24000，v1=22050；默认 24000，决定补的 WAV 头',
            binding: 'user_input',
            required: false,
            default: '24000'
        }
    },

    'getAudioV2': function (req, callback) {
        var text = String(req && req.text !== undefined && req.text !== null ? req.text : '').trim();
        if (text.length === 0) throw '空文本，不合成';
        var voice = String(req && req.voice !== undefined && req.voice !== null ? req.voice : '').trim();
        var bytes = synth(text, voice);
        callback.write(bytes);
        callback.close();
    }
};

var EditorJS = {
    'getAudioSampleRate': function () {
        return toIntVar('sample_rate', 24000);
    },

    'getLocales': function () {
        return { 'zh-CN': '中文', 'en-US': 'English' };
    },

    'getVoices': function (locale) {
        var out = manualVoices();
        var local = loadTable(VOICE_FILE, LOCAL_VOICES);
        for (var name in local) if (hasOwn(local, name)) out[name] = name;
        return out;
    },

    /** 音色页克隆：宿主提供的 data URI 存成本地参考音频表，合成时 multipart 上传。 */
    'cloneVoices': function (requests) {
        var table = loadTable(VOICE_FILE, LOCAL_VOICES);
        var out = [];
        var reqs = requests || [];
        for (var i = 0; i < reqs.length; i++) {
            var r = reqs[i] || {};
            var url = String(r.url || '').trim();
            var dedupe = String(r.dedupeKey || '').trim() || url;
            var name = String(r.name || '').trim();
            try {
                if (url.indexOf('data:') !== 0) throw '音频必须是 data URI（宿主克隆入口会提供）';
                var hit = '';
                for (var k in table) {
                    if (hasOwn(table, k) && table[k].dedupeKey === dedupe) { hit = k; break; }
                }
                if (hit.length > 0) {
                    out.push({ id: hit, name: name.length > 0 ? name : hit, created: false });
                    continue;
                }
                if (name.length === 0) name = '音色-' + hash36(dedupe).substring(0, 8);
                table[name] = {
                    audio: url,
                    promptText: String(r.promptText || userVar('prompt_text')),
                    dedupeKey: dedupe
                };
                saveTable(VOICE_FILE, table);
                LOCAL_VOICES = table;
                out.push({ id: name, name: name, created: true });
            } catch (e) {
                out.push({ error: String(typeof e === 'object' && e !== null && e.message ? e.message : e) });
            }
        }
        return out;
    },

    'onLoadData': function () { loadTable(VOICE_FILE, LOCAL_VOICES); },
    'onVoiceChanged': function (locale, voice) { }
};
