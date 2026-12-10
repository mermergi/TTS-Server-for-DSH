/*
 * VoiceStudio（debpalash/VoiceStudio）本地引擎插件（DSH PC 宿主）
 *
 * 合成：POST {endpoint}/audio/speech    —— OpenAI 兼容接口
 * 音色：GET  {endpoint}/audio/voices    —— 返回 voices / engines 两个列表
 * 克隆：POST {base}/profiles            —— VoiceStudio 原生音色配置接口
 *
 * 默认后端 http://127.0.0.1:3900/v1，回环访问不需要密钥；
 * 远程访问时填分享 PIN / API key，插件发 Authorization: Bearer。
 * 只依赖宿主的 http / ttsrv.userVars。
 */

var DEFAULT_ENDPOINT = 'http://127.0.0.1:3900/v1';

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function base() {
    var ep = userVar('endpoint');
    if (ep.length === 0) ep = DEFAULT_ENDPOINT;
    return ep.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function speechRoot() {
    return base() + '/v1';
}

function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
}

function toSpeed(rate) {
    var n = parseFloat(rate);
    if (isNaN(n) || n <= 0) n = 50;
    return Math.round(clamp(n / 50, 0.25, 4.0) * 100) / 100;
}

function toIntVar(name, fallback) {
    var n = parseInt(userVar(name), 10);
    return isNaN(n) ? fallback : n;
}

function toFloatVar(name, fallback) {
    var n = parseFloat(userVar(name));
    return isNaN(n) ? fallback : n;
}

function headers() {
    var h = { 'Content-Type': 'application/json' };
    var key = userVar('apikey');
    if (key.length > 0) h.Authorization = 'Bearer ' + key;
    return h;
}

function parseError(text, fallback) {
    try {
        var o = JSON.parse(text);
        var msg = '';
        if (o.error && o.error.message) msg = o.error.message;
        else if (o.detail) msg = typeof o.detail === 'string' ? o.detail : JSON.stringify(o.detail);
        else if (o.message) msg = o.message;
        if (msg) return fallback + '：' + String(msg).substring(0, 250);
    } catch (e) { }
    return fallback + '：' + String(text).substring(0, 250);
}

function check(resp, fallback) {
    if (!resp) throw fallback + '：没有响应';
    if (resp.status < 200 || resp.status >= 300) throw parseError(resp.text(), fallback + ' HTTP ' + resp.status);
    return resp;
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

function joinBytes(parts) {
    var len = 0;
    for (var i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len);
    var off = 0;
    for (var j = 0; j < parts.length; j++) { out.set(parts[j], off); off += parts[j].length; }
    return out;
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

function remoteVoices() {
    var out = {};
    try {
        var resp = check(http.get(speechRoot() + '/audio/voices', headers()), 'VoiceStudio 音色列表');
        var data = resp.json ? resp.json() : JSON.parse(resp.text());
        var list = data.voices || (Array.isArray(data) ? data : []);
        for (var i = 0; i < list.length; i++) {
            var v = list[i];
            var id = typeof v === 'string' ? v : (v.voice_id || v.id || v.name);
            var name = typeof v === 'string' ? v : (v.name || id);
            if (id) out[String(id)] = String(name);
        }
    } catch (e) { }
    return out;
}

function allVoices() {
    var out = remoteVoices();
    var manual = manualVoices();
    for (var k in manual) if (hasOwn(manual, k)) out[k] = manual[k];
    return out;
}

function synth(text, voice, rate) {
    var format = userVar('response_format') || 'wav';
    var body = {
        model: userVar('model') || 'tts-1',
        input: text,
        voice: voice.length > 0 ? voice : (userVar('default_voice') || 'default'),
        response_format: format,
        speed: toSpeed(rate)
    };
    var optional = {
        language: userVar('language'),
        description: userVar('description'),
        instruct: userVar('instruct'),
        seed: userVar('seed'),
        num_step: userVar('num_step'),
        guidance_scale: userVar('guidance_scale')
    };
    for (var k in optional) {
        if (!hasOwn(optional, k) || optional[k].length === 0) continue;
        if (k === 'seed' || k === 'num_step') body[k] = toIntVar(k, 0);
        else if (k === 'guidance_scale') body[k] = toFloatVar(k, 2);
        else body[k] = optional[k];
    }

    var resp = check(http.post(speechRoot() + '/audio/speech', JSON.stringify(body), headers()), 'VoiceStudio 合成');
    var bytes = resp.bytes();
    if (bytes === null || bytes.length < 100) throw 'VoiceStudio 音频为空';
    if (format === 'pcm') return joinBytes([wavHeader(bytes.length, toIntVar('sample_rate', 24000)), bytes]);
    return bytes;
}

var PluginJS = {
    'name': 'VoiceStudio（本地）',
    'id': 'mermergi.tts.voicestudio.local',
    'author': 'tts-relay',
    'description': 'debpalash/VoiceStudio 本地后端：OpenAI 兼容 /v1/audio/speech，自动拉音色列表，支持原生音色克隆',
    'version': 1,
    'vars': {
        endpoint: {
            label: '服务地址',
            hint: '可选。后端根地址，留空用 http://127.0.0.1:3900/v1',
            binding: 'user_input',
            required: false,
            default: 'http://127.0.0.1:3900/v1'
        },
        apikey: {
            label: 'API 密钥 / 分享 PIN',
            hint: '可选。回环访问不用填；远程访问时填，发 Authorization: Bearer',
            binding: 'user_input',
            required: false
        },
        model: {
            label: '引擎 / 模型',
            hint: '可选。tts-1 / tts-1-hd 用应用当前引擎；也可填 omnivoice / voxcpm2 / cosyvoice 等，默认 tts-1',
            binding: 'user_input',
            required: false,
            default: 'tts-1'
        },
        default_voice: {
            label: '默认音色',
            hint: '可选。default、已保存的音色配置 ID 或引擎预设名，默认 default',
            binding: 'user_input',
            required: false,
            default: 'default'
        },
        voice_ids: {
            label: '额外音色',
            hint: '可选。voice_id=显示名; 其它ID=名字；服务端音色列表会自动拉取',
            binding: 'user_input',
            required: false
        },
        response_format: {
            label: '音频格式',
            hint: '可选。mp3 / opus / aac / flac / wav / pcm，默认 wav；pcm 会自动补 WAV 头',
            binding: 'user_input',
            required: false,
            default: 'wav'
        },
        sample_rate: {
            label: 'PCM 采样率',
            hint: '可选。仅 response_format=pcm 时用来补 WAV 头，默认 24000',
            binding: 'user_input',
            required: false,
            default: '24000'
        },
        language: {
            label: '语种',
            hint: '可选。ISO 639-1 代码，如 zh / en；留空交给引擎自动判断',
            binding: 'user_input',
            required: false
        },
        instruct: {
            label: '风格指令',
            hint: '可选。传给引擎的风格指令',
            binding: 'user_input',
            required: false
        },
        description: {
            label: '音色描述',
            hint: '可选。VoxCPM2 的 voice design 描述',
            binding: 'user_input',
            required: false
        },
        seed: {
            label: '随机种子',
            hint: '可选。固定种子可复现同一段声音',
            binding: 'user_input',
            required: false
        },
        num_step: {
            label: 'num_step',
            hint: '可选。迭代步数，32 是质量预设；留空用应用默认',
            binding: 'user_input',
            required: false
        },
        guidance_scale: {
            label: 'guidance_scale',
            hint: '可选。默认 2.0；留空用应用默认',
            binding: 'user_input',
            required: false
        }
    },

    'getAudioV2': function (req, callback) {
        var text = String(req && req.text !== undefined && req.text !== null ? req.text : '').trim();
        if (text.length === 0) throw '空文本，不合成';
        var voice = String(req && req.voice !== undefined && req.voice !== null ? req.voice : '').trim();
        var bytes = synth(text, voice, req && req.rate);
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
        return allVoices();
    },

    /** VoiceStudio 原生克隆：POST /profiles，kind=clone，ref_audio 用宿主给的 data URI。 */
    'cloneVoices': function (requests) {
        var out = [];
        var reqs = requests || [];
        for (var i = 0; i < reqs.length; i++) {
            var r = reqs[i] || {};
            var name = String(r.name || '').trim();
            var url = String(r.url || '').trim();
            try {
                if (name.length === 0) throw '音色名不能为空';
                if (url.length === 0) throw '参考音频为空';
                var body = {
                    name: name,
                    kind: 'clone',
                    ref_audio: url,
                    ref_text: String(r.promptText || ''),
                    language: userVar('language') || 'Auto'
                };
                var resp = check(http.post(base() + '/profiles', JSON.stringify(body), headers()), 'VoiceStudio 音色克隆');
                var data = {};
                try { data = resp.json ? resp.json() : JSON.parse(resp.text()); } catch (e) { }
                var id = String(data.id || data.profile_id || data.voice_id || name);
                out.push({ id: id, name: name, created: true });
            } catch (e) {
                out.push({ error: String(typeof e === 'object' && e !== null && e.message ? e.message : e) });
            }
        }
        return out;
    },

    'onLoadData': function () { },
    'onVoiceChanged': function (locale, voice) { }
};
