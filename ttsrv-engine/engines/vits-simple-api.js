/*
 * vits-simple-api 本地服务引擎插件（DSH PC 宿主）
 *
 * 合成：GET {endpoint}/voice/vits?text=...&id=...&format=wav&lang=zh&length=...
 * 音色：GET {endpoint}/voice/speakers
 * 还可切换 /voice/gpt-sovits、/voice/bert-vits2、/voice/w2v2-vits、/voice/hubert-vits。
 * 响应直接返回音频字节；采样率由服务加载的模型决定，用变量告诉宿主。
 * 只依赖宿主的 http / ttsrv.userVars。
 */

var ENDPOINTS = {
    'vits': '/voice/vits',
    'gpt-sovits': '/voice/gpt-sovits',
    'bert-vits2': '/voice/bert-vits2',
    'w2v2-vits': '/voice/w2v2-vits',
    'hubert-vits': '/voice/hubert-vits'
};

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function root() {
    var ep = userVar('endpoint');
    if (ep.length === 0) ep = 'http://127.0.0.1:23456';
    return ep.replace(/\/+$/, '');
}

function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
}

function toLength(rate) {
    var n = parseFloat(rate);
    if (isNaN(n) || n <= 0) n = 50;
    var speed = clamp(n / 50, 0.5, 2.0);
    return Math.round((1 / speed) * 100) / 100;
}

function toIntVar(name, fallback) {
    var n = parseInt(userVar(name), 10);
    return isNaN(n) ? fallback : n;
}

function parseError(text, fallback) {
    try {
        var o = JSON.parse(text);
        var msg = o.detail || o.message || o.error || '';
        if (msg) return fallback + '：' + String(msg).substring(0, 250);
    } catch (e) { }
    return fallback + '：' + String(text).substring(0, 250);
}

function check(resp, fallback) {
    if (!resp) throw fallback + '：没有响应';
    if (resp.status < 200 || resp.status >= 300) throw parseError(resp.text(), fallback + ' HTTP ' + resp.status);
    return resp;
}

function queryString(params) {
    var parts = [];
    for (var k in params) {
        if (!hasOwn(params, k) || params[k] === undefined || params[k] === null || String(params[k]).length === 0) continue;
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])));
    }
    return parts.join('&');
}

function synth(text, voice, rate) {
    var model = userVar('model') || 'vits';
    var path = ENDPOINTS[model];
    if (!path) throw '不支持的模型类型：' + model + '（可用 vits / gpt-sovits / bert-vits2 / w2v2-vits / hubert-vits）';

    var params = {
        text: text,
        id: voice.length > 0 ? voice : (userVar('default_voice') || '0'),
        format: userVar('format') || 'wav',
        lang: userVar('lang') || 'auto',
        length: toLength(rate),
        noise: userVar('noise'),
        noisew: userVar('noisew'),
        segment_size: userVar('segment_size')
    };
    var key = userVar('apikey');
    if (key.length > 0) params.api_key = key;

    var resp = check(http.get(root() + path + '?' + queryString(params)), 'vits-simple-api 合成');
    return resp.bytes();
}

function flattenSpeakers(data) {
    var out = {};
    if (!data || typeof data !== 'object') return out;
    if (!data.speakers && !data.data && data.message !== undefined) return out;
    var source = data.speakers || data.data || data;
    if (Array.isArray(source)) {
        for (var i = 0; i < source.length; i++) {
            var v = source[i];
            var id = typeof v === 'string' ? String(i) : String(v.id !== undefined ? v.id : i);
            out[id] = typeof v === 'string' ? v : String(v.name || id);
        }
        return out;
    }
    for (var k in source) {
        if (!hasOwn(source, k)) continue;
        var val = source[k];
        if (val && typeof val === 'object' && !Array.isArray(val)) {
            for (var k2 in val) if (hasOwn(val, k2)) out[k2] = String(val[k2]);
        } else out[k] = String(val);
    }
    return out;
}

var PluginJS = {
    'name': 'vits-simple-api（本地部署）',
    'id': 'mermergi.tts.vitssimpleapi.local',
    'author': 'tts-relay',
    'description': 'vits-simple-api 本地服务：VITS / GPT-SoVITS / Bert-VITS2 / W2V2-VITS / Hubert-VITS 多模型统一接口',
    'version': 1,
    'vars': {
        endpoint: {
            label: '服务地址',
            hint: '可选。app.py 所在根地址，留空用 http://127.0.0.1:23456',
            binding: 'user_input',
            required: false,
            default: 'http://127.0.0.1:23456'
        },
        model: {
            label: '模型类型',
            hint: '可选。vits / gpt-sovits / bert-vits2 / w2v2-vits / hubert-vits，默认 vits',
            binding: 'user_input',
            required: false,
            default: 'vits'
        },
        apikey: {
            label: 'API 密钥',
            hint: '可选。config.yaml 开启 api_key_enabled 时填，会作为 api_key 查询参数发送',
            binding: 'user_input',
            required: false
        },
        default_voice: {
            label: '默认说话人 ID',
            hint: '可选。默认 0',
            binding: 'user_input',
            required: false,
            default: '0'
        },
        lang: {
            label: '语种',
            hint: '可选。auto / zh / ja / mix，mix 需用 [ZH]...[ZH][JA]...[JA] 标记，默认 auto',
            binding: 'user_input',
            required: false,
            default: 'auto'
        },
        format: {
            label: '音频格式',
            hint: '可选。wav / ogg / mp3 / flac / silk，默认 wav',
            binding: 'user_input',
            required: false,
            default: 'wav'
        },
        noise: {
            label: 'noise',
            hint: '可选。VITS 噪声尺度，留空用服务端默认',
            binding: 'user_input',
            required: false
        },
        noisew: {
            label: 'noisew',
            hint: '可选。VITS 时长噪声尺度，留空用服务端默认',
            binding: 'user_input',
            required: false
        },
        segment_size: {
            label: 'segment_size',
            hint: '可选。分段大小，留空用服务端默认',
            binding: 'user_input',
            required: false
        },
        sample_rate: {
            label: '输出采样率',
            hint: '可选。取决于加载模型的 config.json，默认 22050；只影响宿主解码',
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
        if (bytes === null || bytes.length < 100) throw 'vits-simple-api 音频为空';
        callback.write(bytes);
        callback.close();
    }
};

var EditorJS = {
    'getAudioSampleRate': function () {
        return toIntVar('sample_rate', 22050);
    },

    'getLocales': function () {
        return { 'zh-CN': '中文', 'ja-JP': '日本語', 'en-US': 'English' };
    },

    'getVoices': function (locale) {
        var out = {};
        try {
            var params = {};
            var key = userVar('apikey');
            if (key.length > 0) params.api_key = key;
            var url = root() + '/voice/speakers' + (queryString(params) ? '?' + queryString(params) : '');
            var resp = check(http.get(url), 'vits-simple-api 音色列表');
            var data = resp.json ? resp.json() : JSON.parse(resp.text());
            out = flattenSpeakers(data);
        } catch (e) { }
        return out;
    },

    'onLoadData': function () { },
    'onVoiceChanged': function (locale, voice) { }
};
