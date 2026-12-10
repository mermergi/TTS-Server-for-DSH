/*
 * OpenAI 兼容本地 TTS 引擎插件（DSH PC 宿主）
 *
 * 接口：POST {endpoint}/audio/speech
 * Body: { model, input, voice, speed, response_format }
 * 响应：直接返回音频字节（wav/mp3/flac），不用 base64。
 *
 * 适配本地实现了 OpenAI speech API 的服务，例如 Vox、fastkokoro、
 * tts-studio、local-tts-studio 等；只依赖宿主的 http / ttsrv.userVars。
 */

var DEFAULT_ENDPOINT = 'http://127.0.0.1:8000/v1';
var DEFAULT_VOICE = 'default';

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function root() {
    var ep = userVar('endpoint');
    if (ep.length === 0) ep = DEFAULT_ENDPOINT;
    return ep.replace(/\/+$/, '');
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

function parseError(text, fallback) {
    try {
        var o = JSON.parse(text);
        var msg = o.error && o.error.message ? o.error.message : (o.detail || o.message || '');
        if (msg) return fallback + '：' + String(msg).substring(0, 250);
    } catch (e) { }
    return fallback + '：' + String(text).substring(0, 250);
}

function voiceMap() {
    var out = {};
    var raw = userVar('voice_ids');
    var parts = raw.split(';');
    for (var i = 0; i < parts.length; i++) {
        var kv = parts[i].split('=');
        if (kv.length >= 2 && kv[0].trim().length > 0) {
            out[kv[0].trim()] = kv.slice(1).join('=').trim();
        } else if (parts[i].trim().length > 0) {
            out[parts[i].trim()] = parts[i].trim();
        }
    }
    return out;
}

var PluginJS = {
    'name': 'OpenAI 兼容本地 TTS',
    'id': 'mermergi.tts.openai.local',
    'author': 'tts-relay',
    'description': '本地 OpenAI 兼容语音接口 /v1/audio/speech：Vox、fastkokoro、tts-studio、local-tts-studio 等',
    'version': 1,
    'vars': {
        endpoint: {
            label: '服务地址',
            hint: '可选。包含 /v1 的根地址，留空用 http://127.0.0.1:8000/v1',
            binding: 'user_input',
            required: false,
            default: 'http://127.0.0.1:8000/v1'
        },
        apikey: {
            label: 'API 密钥',
            hint: '可选。本地服务一般不用填；填了就发 Authorization: Bearer',
            binding: 'user_input',
            required: false
        },
        model: {
            label: '模型名',
            hint: '可选。例如 kokoro-82m；留空则请求里不带 model 字段',
            binding: 'user_input',
            required: false
        },
        voice_ids: {
            label: '音色列表',
            hint: '可选。格式 voice_id=显示名; voice_id2=名字2；直接写 voice_id 也行',
            binding: 'user_input',
            required: false
        },
        default_voice: {
            label: '默认音色',
            hint: '可选。留空用 default；服务不支持 default 时请填具体音色 ID',
            binding: 'user_input',
            required: false,
            default: DEFAULT_VOICE
        },
        response_format: {
            label: '音频格式',
            hint: '可选。wav / mp3 / flac / opus / aac，默认 wav；服务不支持时会报错',
            binding: 'user_input',
            required: false,
            default: 'wav'
        },
        sample_rate: {
            label: '输出采样率',
            hint: '可选。只影响宿主解码，默认 24000；Kokoro=24000，Piper=22050',
            binding: 'user_input',
            required: false,
            default: '24000'
        }
    },

    'getAudioV2': function (req, callback) {
        var text = String(req && req.text !== undefined && req.text !== null ? req.text : '').trim();
        if (text.length === 0) throw '空文本，不合成';

        var voice = String(req && req.voice !== undefined && req.voice !== null ? req.voice : '').trim();
        if (voice.length === 0) voice = userVar('default_voice') || DEFAULT_VOICE;

        var body = {
            input: text,
            voice: voice,
            speed: toSpeed(req && req.rate),
            response_format: userVar('response_format') || 'wav'
        };
        var model = userVar('model');
        if (model.length > 0) body.model = model;

        var headers = { 'Content-Type': 'application/json' };
        var apikey = userVar('apikey');
        if (apikey.length > 0) headers.Authorization = 'Bearer ' + apikey;

        var resp = http.post(root() + '/audio/speech', JSON.stringify(body), headers);
        if (!resp) throw '本地 TTS 服务没有响应';
        if (resp.status < 200 || resp.status >= 300) {
            throw parseError(resp.text(), '本地 TTS HTTP ' + resp.status);
        }
        var bytes = resp.bytes();
        if (bytes === null || bytes.length < 100) throw '本地 TTS 音频为空';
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
        return voiceMap();
    },

    'onLoadData': function () { },
    'onVoiceChanged': function (locale, voice) { }
};
