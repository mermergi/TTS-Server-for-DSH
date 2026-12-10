/*
 * Fish-Speech / OpenAudio 本地服务引擎插件（DSH PC 宿主）
 *
 * 合成：POST {endpoint}/v1/tts，JSON（Content-Type: application/json 也可）
 * 音色：GET  {endpoint}/v1/references/list?format=json
 * 克隆：POST {endpoint}/v1/references/add（multipart）
 * 响应：直接返回音频字节（wav/mp3/opus/pcm），默认 44100 Hz。
 * 只依赖宿主的 http / fs / ttsrv.userVars。
 */

var VOICE_FILE = 'fish-speech-voices.json';
var LOCAL_VOICES = null;
var SERVER_VOICES = null;
var SERVER_VOICES_AT = 0;

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function root() {
    var ep = userVar('endpoint');
    if (ep.length === 0) ep = 'http://127.0.0.1:8080';
    return ep.replace(/\/+$/, '');
}

function authHeaders(json) {
    var h = {};
    if (json) h['Content-Type'] = 'application/json';
    var key = userVar('apikey');
    if (key.length > 0) h.Authorization = 'Bearer ' + key;
    return h;
}

function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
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

function audioFromUri(uri) {
    var m = /^data:audio\/([^;]+);base64,([\s\S]*)$/.exec(String(uri));
    if (!m) throw '音频必须是 data URI（宿主克隆入口会提供）';
    return { mime: 'audio/' + m[1], bytes: b64Bytes(m[2]) };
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

function serverVoices() {
    if (SERVER_VOICES !== null && Date.now() - SERVER_VOICES_AT < 30000) return SERVER_VOICES;
    var out = {};
    try {
        var headers = authHeaders(false);
        headers.Accept = 'application/json';
        var resp = http.get(root() + '/v1/references/list?format=json', headers);
        check(resp, 'Fish-Speech 音色列表');
        var data = resp.json ? resp.json() : JSON.parse(resp.text());
        var ids = data.reference_ids || data.references || data.voices || [];
        if (!Array.isArray(ids) && data.reference_ids) ids = [data.reference_ids];
        for (var i = 0; i < ids.length; i++) {
            var id = typeof ids[i] === 'string' ? ids[i] : (ids[i].id || ids[i].reference_id || ids[i].name);
            if (id) out[String(id)] = String(ids[i].name || id);
        }
    } catch (e) { }
    SERVER_VOICES = out;
    SERVER_VOICES_AT = Date.now();
    return out;
}

function allVoices() {
    var out = manualVoices();
    var srv = serverVoices();
    for (var k in srv) if (hasOwn(srv, k)) out[k] = srv[k];
    var local = loadTable(VOICE_FILE, LOCAL_VOICES);
    for (var name in local) if (hasOwn(local, name)) out[name] = name;
    return out;
}

function synth(text, voice) {
    var body = {
        text: text,
        format: userVar('format') || 'wav',
        streaming: false,
        normalize: true,
        chunk_length: toIntVar('chunk_length', 200),
        top_k: toIntVar('top_k', 30),
        top_p: toFloatVar('top_p', 0.7),
        temperature: toFloatVar('temperature', 0.7),
        use_memory_cache: 'off'
    };
    var seed = userVar('seed');
    if (seed.length > 0) body.seed = toIntVar('seed', 0);

    if (voice.indexOf('data:') === 0) {
        var audio = audioFromUri(voice);
        body.references = [{ audio: b64ToText(audio.bytes), text: userVar('prompt_text') }];
    } else if (voice.length > 0) {
        body.reference_id = voice;
    } else {
        var def = userVar('default_voice');
        if (def.length > 0) body.reference_id = def;
    }

    var resp = check(http.post(root() + '/v1/tts', JSON.stringify(body), authHeaders(true)), 'Fish-Speech 合成');
    return resp.bytes();
}

function b64ToText(bytes) {
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
        var a = bytes[i];
        var b = i + 1 < bytes.length ? bytes[i + 1] : 0;
        var c = i + 2 < bytes.length ? bytes[i + 2] : 0;
        out += chars.charAt(a >> 2) + chars.charAt(((a & 3) << 4) | (b >> 4));
        out += i + 1 < bytes.length ? chars.charAt(((b & 15) << 2) | (c >> 6)) : '=';
        out += i + 2 < bytes.length ? chars.charAt(c & 63) : '=';
    }
    return out;
}

var PluginJS = {
    'name': 'Fish-Speech（本地部署）',
    'id': 'mermergi.tts.fishspeech.local',
    'author': 'tts-relay',
    'description': 'Fish-Speech / OpenAudio 本地服务：/v1/tts 合成、服务端 reference_id 音色与内联参考音频克隆',
    'version': 1,
    'vars': {
        endpoint: {
            label: '服务地址',
            hint: '可选。api_server.py 的根地址，留空用 http://127.0.0.1:8080',
            binding: 'user_input',
            required: false,
            default: 'http://127.0.0.1:8080'
        },
        apikey: {
            label: 'API 密钥',
            hint: '可选。服务端启动带 --api-key 时填，发 Authorization: Bearer',
            binding: 'user_input',
            required: false
        },
        default_voice: {
            label: '默认音色',
            hint: '可选。服务端 references 目录里的 reference_id',
            binding: 'user_input',
            required: false
        },
        voice_ids: {
            label: '额外音色',
            hint: '可选。reference_id=显示名; 其它ID=名字；服务端列表会自动拉取',
            binding: 'user_input',
            required: false
        },
        prompt_text: {
            label: '参考文本',
            hint: '可选。内联参考音频（data URI）对应的转写文本',
            binding: 'user_input',
            required: false
        },
        format: {
            label: '音频格式',
            hint: '可选。wav / mp3 / opus / pcm，默认 wav；opus 为 48kHz',
            binding: 'user_input',
            required: false,
            default: 'wav'
        },
        sample_rate: {
            label: '输出采样率',
            hint: '可选。wav/pcm 默认 44100，opus 填 48000；只影响宿主解码',
            binding: 'user_input',
            required: false,
            default: '44100'
        },
        chunk_length: {
            label: '分块长度',
            hint: '可选。100–1000，默认 200',
            binding: 'user_input',
            required: false,
            default: '200'
        },
        top_k: {
            label: 'top_k',
            hint: '可选。默认 30',
            binding: 'user_input',
            required: false,
            default: '30'
        },
        top_p: {
            label: 'top_p',
            hint: '可选。默认 0.7',
            binding: 'user_input',
            required: false,
            default: '0.7'
        },
        temperature: {
            label: 'temperature',
            hint: '可选。默认 0.7',
            binding: 'user_input',
            required: false,
            default: '0.7'
        },
        seed: {
            label: '随机种子',
            hint: '可选。留空用服务端随机种子',
            binding: 'user_input',
            required: false
        }
    },

    'getAudioV2': function (req, callback) {
        var text = String(req && req.text !== undefined && req.text !== null ? req.text : '').trim();
        if (text.length === 0) throw '空文本，不合成';
        var voice = String(req && req.voice !== undefined && req.voice !== null ? req.voice : '').trim();
        var bytes = synth(text, voice);
        if (bytes === null || bytes.length < 100) throw 'Fish-Speech 音频为空';
        callback.write(bytes);
        callback.close();
    }
};

var EditorJS = {
    'getAudioSampleRate': function () {
        return toIntVar('sample_rate', 44100);
    },

    'getLocales': function () {
        return { 'zh-CN': '中文', 'en-US': 'English' };
    },

    'getVoices': function (locale) {
        return allVoices();
    },

    /** 音色页克隆：宿主下载音频成 data URI，这里注册成服务端 reference。 */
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
                var id = 'voice_' + hash36(dedupe).substring(0, 12);
                var form = multipart(
                    { id: id, text: String(r.promptText || userVar('prompt_text')) },
                    [{ name: 'audio', filename: 'reference.wav', mime: audio.mime, bytes: audio.bytes }]
                );
                var headers = authHeaders(false);
                headers['Content-Type'] = form.type;
                headers.Accept = 'application/json';
                check(http.post(root() + '/v1/references/add', form.body, headers), 'Fish-Speech 克隆');
                table[name] = { id: id, dedupeKey: dedupe };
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
