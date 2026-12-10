/*
 * IndexTTS-2.5 本地服务引擎插件（DSH PC 宿主）
 *
 * 主接口：POST {endpoint}/audio/speech
 *   vLLM-Omni 的 OpenAI 兼容端点，body 里可带 extra_params（语言、情感向量/文本）。
 * 音色：POST {endpoint}/audio/voices（multipart 上传一次，之后用 voice 名字复用）
 * 响应：直接返回 WAV 字节，22050 Hz 单声道。
 * 只依赖宿主的 http / fs / ttsrv.userVars。
 */

var VOICE_FILE = 'indextts-voices.json';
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
    if (ep.length === 0) ep = 'http://127.0.0.1:8092/v1';
    return ep.replace(/\/+$/, '');
}

function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
}

function toSpeed(rate) {
    var n = parseFloat(rate);
    if (isNaN(n) || n <= 0) n = 50;
    return Math.round(clamp(n / 50, 0.5, 2.0) * 100) / 100;
}

function toIntVar(name, fallback) {
    var n = parseInt(userVar(name), 10);
    return isNaN(n) ? fallback : n;
}

function toFloatVar(name, fallback) {
    var n = parseFloat(userVar(name));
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
        var msg = o.detail || o.message || (o.error && o.error.message) || '';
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

function audioFromUri(uri) {
    var m = /^data:audio\/([^;]+);base64,([\s\S]*)$/.exec(String(uri));
    if (!m) throw '音频必须是 data URI（宿主克隆入口会提供）';
    return { mime: 'audio/' + m[1], bytes: b64Bytes(m[2]) };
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

function allVoices() {
    var out = manualVoices();
    var local = loadTable(VOICE_FILE, LOCAL_VOICES);
    for (var name in local) if (hasOwn(local, name)) out[name] = name;
    return out;
}

function emoVector() {
    var raw = userVar('emo_vector');
    if (raw.length === 0) return null;
    var parts = raw.split(/[,，\s]+/);
    var out = [];
    for (var i = 0; i < parts.length && i < 8; i++) {
        var n = parseFloat(parts[i]);
        out.push(isNaN(n) ? 0 : n);
    }
    while (out.length < 8) out.push(0);
    return out;
}

function synth(text, voice) {
    var extra = {
        lang: userVar('lang') || 'zh',
        text_normalization: true
    };
    var vec = emoVector();
    if (vec) {
        extra.emo_vector = vec;
        extra.emo_alpha = toFloatVar('emo_alpha', 1.0);
    }
    var emoText = userVar('emo_text');
    if (emoText.length > 0) {
        extra.use_emo_text = true;
        extra.emo_text = emoText;
    }

    var body = {
        model: userVar('model') || 'IndexTeam/IndexTTS-2.5',
        input: text,
        response_format: userVar('response_format') || 'wav',
        speed: toSpeed(arguments.length > 2 ? arguments[2] : 50),
        extra_params: extra
    };
    var chosen = voice.length > 0 ? voice : userVar('default_voice');
    if (chosen.length > 0) body.voice = chosen;

    var headers = { 'Content-Type': 'application/json' };
    var resp = check(http.post(root() + '/audio/speech', JSON.stringify(body), headers), 'IndexTTS 合成');
    return resp.bytes();
}

var PluginJS = {
    'name': 'IndexTTS-2.5（本地部署）',
    'id': 'mermergi.tts.indextts.local',
    'author': 'tts-relay',
    'description': 'IndexTTS-2.5 本地 vLLM-Omni OpenAI 兼容接口：音色上传、语言与情感向量/情感文本控制',
    'version': 1,
    'vars': {
        endpoint: {
            label: '服务地址',
            hint: '可选。含 /v1 的根地址，留空用 http://127.0.0.1:8092/v1',
            binding: 'user_input',
            required: false,
            default: 'http://127.0.0.1:8092/v1'
        },
        model: {
            label: '模型名',
            hint: '可选。默认 IndexTeam/IndexTTS-2.5',
            binding: 'user_input',
            required: false,
            default: 'IndexTeam/IndexTTS-2.5'
        },
        default_voice: {
            label: '默认音色',
            hint: '可选。已上传的音色名字；留空则请求里不带 voice',
            binding: 'user_input',
            required: false
        },
        voice_ids: {
            label: '音色列表',
            hint: '可选。voice_name=显示名; 其它音色=名字',
            binding: 'user_input',
            required: false
        },
        lang: {
            label: '语种',
            hint: '可选。zh/en/ja/es/ar，混排用 zhen，默认 zh',
            binding: 'user_input',
            required: false,
            default: 'zh'
        },
        emo_vector: {
            label: '情感向量',
            hint: '可选。8 个 0–1 数字，顺序：高兴,愤怒,悲伤,害怕,厌恶,忧郁,惊讶,平静',
            binding: 'user_input',
            required: false
        },
        emo_alpha: {
            label: '情感强度',
            hint: '可选。0–1，默认 1；填了情感向量才生效',
            binding: 'user_input',
            required: false,
            default: '1'
        },
        emo_text: {
            label: '情感文本',
            hint: '可选。如「开心地说」，优先级高于情感向量',
            binding: 'user_input',
            required: false
        },
        response_format: {
            label: '音频格式',
            hint: '可选。默认 wav',
            binding: 'user_input',
            required: false,
            default: 'wav'
        },
        sample_rate: {
            label: '输出采样率',
            hint: '可选。2.5 输出 22050 Hz；只影响宿主解码',
            binding: 'user_input',
            required: false,
            default: '22050'
        }
    },

    'getAudioV2': function (req, callback) {
        var text = String(req && req.text !== undefined && req.text !== null ? req.text : '').trim();
        if (text.length === 0) throw '空文本，不合成';
        var voice = String(req && req.voice !== undefined && req.voice !== null ? req.voice : '').trim();
        var bytes = synth(text, voice, req && req.rate);
        if (bytes === null || bytes.length < 100) throw 'IndexTTS 音频为空';
        callback.write(bytes);
        callback.close();
    }
};

var EditorJS = {
    'getAudioSampleRate': function () {
        return toIntVar('sample_rate', 22050);
    },

    'getLocales': function () {
        return { 'zh-CN': '中文', 'en-US': 'English', 'ja-JP': '日本語' };
    },

    'getVoices': function (locale) {
        return allVoices();
    },

    /** 上传参考音频注册音色：POST /v1/audio/voices。 */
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
                if (url.length === 0) throw '音频链接为空';
                var hit = '';
                for (var k in table) {
                    if (hasOwn(table, k) && table[k].dedupeKey === dedupe) { hit = k; break; }
                }
                if (hit.length > 0) {
                    out.push({ id: hit, name: name.length > 0 ? name : hit, created: false });
                    continue;
                }
                var audio = audioFromUri(url);
                if (name.length === 0) name = '音色-' + hash36(dedupe).substring(0, 8);
                var form = multipart(
                    {
                        name: name,
                        consent: 'true',
                        speaker_description: String(r.description || r.speakerDescription || '')
                    },
                    [{ name: 'audio_sample', filename: 'reference.wav', mime: audio.mime, bytes: audio.bytes }]
                );
                check(http.post(root() + '/audio/voices', form.body, { 'Content-Type': form.type }), 'IndexTTS 音色上传');
                table[name] = { dedupeKey: dedupe };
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
