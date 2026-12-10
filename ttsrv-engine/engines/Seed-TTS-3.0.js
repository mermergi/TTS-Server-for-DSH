/*
 * Seed TTS 3.0（火山引擎 · 豆包语音）语音合成插件
 *
 * 合成：POST https://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming
 *       请求头 X-Api-Key；响应是 JSONL 事件，audio 事件的 base64 片段拼起来就是完整 mp3。
 * 文档：https://docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-http-streaming
 *
 * 复刻：POST /api/v3/tts/voice_clone       （声音样本注册成自定义音色）
 * 设计：POST /api/v3/tts/voice_design      （给账号下已购买的 S_ 音色写描述重新设计）
 * 预置音色：内置 3.0 音色表；自定义音色可由复刻钩子创建，或在变量里手工列。
 */

var MODEL = 'doubao-seed-tts-3.0';
var SAMPLE_RATE = 24000;
var AUDIO_FORMAT = 'mp3';
var BIT_RATE = 64000;
var PREVIEW_TEXT = '你好，欢迎使用语音合成。';

/* TTS 3.0 官方预置音色（voice_id → 显示名），来自官方文档音色列表。 */
var PRESET_VOICES = {
    'multi_female_tuanzi_v3_uranus_bigtts': '团子 3.0',
    'multi_male_taocheng_v3_uranus_bigtts': '小天 3.0',
    'multi_male_m191_v3_uranus_bigtts': '云舟 3.0',
    'multi_female_zhixingnv_v3_uranus_bigtts': '知性女声 3.0',
    'multi_female_xinlingjitang_v3_uranus_bigtts': '心灵鸡汤 3.0',
    'multi_male_jamie_v3_uranus_bigtts': 'Jamie 3.0',
    'multi_female_wenrouxiaoya_v3_uranus_bigtts': '温柔小雅 3.0',
    'multi_male_youyoujunzi_v3_uranus_bigtts': '悠悠君子 3.0',
    'multi_female_wenroushunv_v3_uranus_bigtts': '温柔淑女 3.0',
    'multi_male_yangguangqingnian_v3_uranus_bigtts': '阳光青年 3.0',
    'multi_female_kefunvsheng_v3_uranus_bigtts': '暖阳女声 3.0',
    'multi_female_huoliyingxiao_nv_v3_uranus_bigtts': '活力小满 3.0',
    'multi_female_wenroucuishou_lingling_v3_uranus_bigtts': '外呼凌凌 3.0',
    'multi_female_jietingkefu_wanjun_v3_uranus_bigtts': '客服婉君 3.0',
    'multi_female_yingxiaokefu_xiaonan_v3_uranus_bigtts': '营销小楠 3.0',
    'multi_female_sarah_v3_uranus_bigtts': 'Sarah 3.0',
    'multi_female_wenrouzhishijieshuonv_v3_uranus_bigtts': 'Megan 3.0',
    'multi_female_scarlet_p1_v3_uranus_bigtts': 'Scarlet 3.0',
    'multi_female_lana_del_rey_parky_s_p1_v3_uranus_bigtts': 'Ivy 3.0',
    'multi_female_jenny_v3_uranus_bigtts': 'Jenny 3.0',
    'multi_female_yingyujiaoxue_v3_uranus_bigtts': 'Tina老师 3.0',
    'multi_female_zendaya_p1_v3_uranus_bigtts': 'Zendaya 3.0',
    'multi_female_myra_cmb_v3_uranus_bigtts': 'Sunny 3.0',
    'multi_female_myra_v3_uranus_bigtts': 'Myra 3.0',
    'multi_male_michael_kevin_v3_uranus_bigtts': 'Michael_Kevin 3.0',
    'multi_male_michael_v3_uranus_bigtts': 'Hank 3.0',
    'multi_female_mel_v3_uranus_bigtts': 'Mel 3.0',
    'multi_male_kevin_v3_uranus_bigtts': 'Kevin 3.0',
    'multi_male_josh_coery_v3_uranus_bigtts': 'Josiah 3.0',
    'multi_female_xiaoxue_v3_uranus_bigtts': '儿童绘本 3.0',
    'multi_male_xuanyijieshuo_v3_uranus_bigtts': '悬疑解说 3.0',
    'multi_female_shaoergushi_v3_uranus_bigtts': '少儿故事 3.0',
    'multi_male_shenyeboke_v3_uranus_bigtts': '深夜播客 3.0',
    'multi_male_qingcang_v3_uranus_bigtts': '擎苍 3.0',
    'multi_male_m208_v3_uranus_bigtts': 'Levi 3.0',
    'multi_male_audiobooknick_v3_uranus_bigtts': 'Peter 3.0',
    'multi_male_mpho_v3_uranus_bigtts': 'Owen 3.0',
    'multi_male_benukaudiobook_v3_uranus_bigtts': 'Tobias 3.0',
    'multi_male_marcus_v3_uranus_bigtts': 'Marcus 3.0',
    'multi_female_tvbnv_v3_uranus_bigtts': 'TVB女声 3.0',
    'multi_male_yizhipiannan_v3_uranus_bigtts': '译制片男 3.0',
    'multi_female_qiaopinv_v3_uranus_bigtts': '俏皮女声 3.0',
    'multi_male_sunwukong_v3_uranus_bigtts': '猴哥 3.0',
    'multi_female_peiqi_v3_uranus_bigtts': '佩奇猪 3.0',
    'multi_male_ruyayichen_v3_uranus_bigtts': '儒雅逸辰 3.0',
    'multi_female_mizai_v3_uranus_bigtts': '黑猫侦探社咪仔 3.0',
    'multi_male_liangsangmengzai_v3_uranus_bigtts': '亮嗓萌仔 3.0',
    'multi_female_liuchangnv_v3_uranus_bigtts': '流畅女声 3.0',
    'multi_male_lanyinmianbao_v3_uranus_bigtts': '懒音绵宝 3.0',
    'multi_female_chunribu_v3_uranus_bigtts': '春日部姐姐 3.0',
    'multi_female_xiaohe_taiwan_v3_uranus_bigtts': '小何 3.0',
    'multi_male_kailangdidi_v3_uranus_bigtts': '开朗弟弟 3.0',
    'multi_male_tim_v3_uranus_bigtts': 'Tim 3.0',
    'multi_female_stokie_v3_uranus_bigtts': 'Stokie 3.0',
    'multi_female_lisa_v3_uranus_bigtts': 'Lisa 3.0',
    'multi_female_lisaamused_v3_uranus_bigtts': 'Grace 3.0',
    'multi_female_dacey_v3_uranus_bigtts': 'Dacey 3.0',
    'multi_male_emompho_v3_uranus_bigtts': 'Mpho 3.0',
    'multi_female_emosarah_v3_uranus_bigtts': 'Naomi 3.0',
    'multi_female_changshadialectfemalevoicedb_1_v3_uranus_bigtts': '长沙小湘 3.0',
    'multi_male_cantonesemalevoicedb_3_v3_uranus_bigtts': '粤语小滨 3.0',
    'multi_female_henandialectfemalevoicedb_1_v3_uranus_bigtts': '豫州小妮 3.0',
    'multi_female_sichuandialectfemalevoicedb_3_v3_uranus_bigtts': '安逸川妹 3.0',
    'multi_female_cantonesefemalevoicedb_4_v3_uranus_bigtts': '粤语小洁 3.0',
    'multi_female_sharron_v3_uranus_bigtts': 'Sharron 3.0',
    'multi_female_rachel_p1_v3_uranus_bigtts': 'Rachel 3.0',
    'multi_male_joker_v3_uranus_bigtts': 'Joker 3.0'
};

/* 语气标签：文档里的 82 个标签（中英文写法）与 fidelity_boost=true 时的 36 个闭集合。
 * https://docs.volcengine.com/docs/doubao-voice/audio-emotion-tag-inline-best-practices */
var TAGS_ALL = ['[angry]','[bored]','[chuckles]','[clears throat]','[clicks tongue]','[commanding]','[confident]','[coughs]','[cries]','[crying]','[curious]','[desperate]','[disappointed]','[disgusted]','[distressed]','[embarrassed]','[excited]','[exhales sharply]','[exhales]','[fast]','[fearful]','[frustrated]','[gasps]','[giggles]','[groans]','[grunts]','[guilty]','[happy]','[high pitch]','[hopeless]','[hurried]','[in pain]','[indifferent]','[inhales deeply]','[inhales]','[laughing hysterically]','[laughing]','[laughs]','[loud]','[low pitch]','[muttering]','[nervous]','[panicked]','[panting]','[pants]','[pleading]','[puzzled]','[quiet]','[reassuring]','[sad]','[sarcastic]','[scoffs]','[screams]','[serious]','[shouting]','[sighs]','[slow]','[smacks lips]','[sneezes]','[sniffs]','[sobs]','[soft]','[stammering]','[surprised]','[swallows]','[sympathetic]','[thoughtful]','[tired]','[trembling]','[very fast]','[very high pitch]','[very loud]','[very low pitch]','[very quiet]','[very slow]','[wails]','[weak]','[wheezing]','[whimpers]','[whispering]','[worried]','[yawns]','[严肃]','[伤心]','[低音量]','[倒吸气]','[兴奋]','[冷漠]','[厌恶]','[叹气]','[同情]','[吞咽]','[吸气]','[呜咽]','[呻吟]','[呼气]','[命令]','[咂嘴]','[咕哝]','[咯咯笑]','[咳嗽]','[哭声]','[啧舌]','[喘息]','[喘鸣]','[嚎哭]','[声音颤抖]','[大喊]','[失控狂笑]','[失望]','[好奇]','[安抚]','[尖叫]','[尴尬]','[开心]','[心理痛苦]','[快速]','[急促]','[急促呼气]','[急切无助]','[恐惧]','[恐慌]','[恳求]','[惊讶]','[愧疚]','[慢速]','[打哈欠]','[打喷嚏]','[抽泣]','[抽鼻子]','[担心]','[挫败]','[无力]','[无望]','[无聊]','[极低音量]','[极高音量]','[深吸气]','[清嗓]','[生气]','[疑惑]','[疲惫]','[疼痛中说话]','[笑声]','[紧张]','[结巴]','[耳语]','[自信]','[若有所思]','[讽刺]','[语速很快]','[语速很慢]','[轻柔发声]','[轻笑]','[轻蔑哼声]','[边哭边说]','[边喘气边说]','[边笑边说]','[闷哼]','[音高低]','[音高很低]','[音高很高]','[音高高]','[高音量]'];
var TAGS_FAST = ['[angry]','[chuckles]','[clears throat]','[coughs]','[crying]','[desperate]','[disgusted]','[excited]','[exhales sharply]','[fearful]','[frustrated]','[gasps]','[giggles]','[groans]','[happy]','[inhales deeply]','[laughs]','[muttering]','[nervous]','[panicked]','[pants]','[sad]','[sarcastic]','[scoffs]','[shouting]','[sighs]','[sneezes]','[sniffs]','[sobs]','[stammering]','[surprised]','[tired]','[trembling]','[wheezing]','[whispering]','[yawns]','[伤心]','[倒吸气]','[兴奋]','[厌恶]','[叹气]','[咯咯笑]','[大喊]','[开心]','[惊讶]','[打哈欠]','[抽泣]','[深吸气]','[生气]','[疲惫]','[笑声]','[紧张]','[结巴]','[耳语]','[讽刺]','[轻笑]'];

function tagIndex(list) {
    var out = {};
    for (var i = 0; i < list.length; i++) out[String(list[i]).toLowerCase()] = list[i];
    return out;
}
var TAG_INDEX = tagIndex(TAGS_ALL);
var TAG_FAST_INDEX = tagIndex(TAGS_FAST);

/** 用户写的标签（带/不带方括号、英文/中文、逗号分隔）→ 官方写法，最多 3 个。 */
function normalizeTags(raw) {
    var text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (text.length === 0) return [];
    var bracketed = text.match(/\[[^\]]{1,40}\]/g);
    var tokens = bracketed ? bracketed : text.split(/[,，;；\s]+/);
    var out = [];
    for (var i = 0; i < tokens.length; i++) {
        var tok = tokens[i].trim();
        if (tok.length === 0) continue;
        if (tok.charAt(0) !== '[') tok = '[' + tok;
        if (tok.charAt(tok.length - 1) !== ']') tok += ']';
        var canonical = TAG_INDEX[tok.toLowerCase()];
        if (canonical && out.indexOf(canonical) < 0) out.push(canonical);
        if (out.length >= 3) break;
    }
    return out;
}

/** 按音色取标签：音色专属优先于全局默认。 */
function toneTagsFor(voice) {
    var map = userVar('tone_tags_map');
    var parts = map.split(';');
    for (var i = 0; i < parts.length; i++) {
        var kv = parts[i].split('=');
        if (kv.length >= 2 && kv[0].trim() === voice) return normalizeTags(kv.slice(1).join('='));
    }
    return normalizeTags(userVar('tone_tags'));
}

/* 插件本地保存的自定义音色表（宿主有 fs 时落盘，跨重启保留）。 */
var CLONE_FILE = 'seed-tts-3-clones.json';
var DESIGN_FILE = 'seed-tts-3-designs.json';
var CLONES = null;
var DESIGNS = null;

// ───────────────────────── 小工具 ─────────────────────────

function userVar(name) {
    var v = ttsrv.userVars[name];
    return (v === undefined || v === null) ? '' : String(v).trim();
}

function apiRoot() {
    var ep = userVar('endpoint');
    return (ep.length > 0 ? ep : 'https://voice.cn-beijing.volces.com').replace(/\/+$/, '');
}

function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
}

/** 宿主档位 50 = 正常。 */
function toSpeed(x) {
    var n = parseFloat(x);
    if (isNaN(n) || n <= 0) n = 50;
    return Math.round(clamp(n / 50, 0.5, 2.0) * 100) / 100;
}

function toVolume(x) {
    var n = parseFloat(x);
    if (isNaN(n) || n <= 0) n = 50;
    return Math.round(clamp(n / 50, 0.5, 2.0) * 100) / 100;
}

function toPitch(x) {
    var n = parseFloat(x);
    if (isNaN(n) || n <= 0) n = 50;
    return Math.round(clamp(Math.round((n - 50) / 50 * 12), -12, 12));
}

function requestId() {
    return Date.now().toString(16) + Math.random().toString(16).substring(2);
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
        if (o && o.message) return fallback + '：' + String(o.message).substring(0, 200) + (o.code !== undefined ? '（' + o.code + '）' : '');
    } catch (e) { }
    return fallback + '：' + text.substring(0, 200);
}

function readAll(ins, keepNewline) {
    var r = new java.io.BufferedReader(new java.io.InputStreamReader(ins, 'UTF-8'));
    var out = '';
    var line;
    while ((line = r.readLine()) !== null) out += line + (keepNewline ? '\n' : '');
    r.close();
    return out;
}

/** POST JSON，带 X-Api-Key；非 2xx 把服务端原话带出来。 */
function postJson(path, body, apikey, readTimeoutMs) {
    var conn = new java.net.URL(apiRoot() + path).openConnection();
    conn.setRequestMethod('POST');
    conn.setDoOutput(true);
    conn.setConnectTimeout(15000);
    conn.setReadTimeout(readTimeoutMs || 60000);
    conn.setRequestProperty('X-Api-Key', apikey);
    conn.setRequestProperty('X-Api-Request-Id', requestId());
    conn.setRequestProperty('Content-Type', 'application/json');

    var w = new java.io.OutputStreamWriter(conn.getOutputStream(), 'UTF-8');
    w.write(JSON.stringify(body));
    w.flush();
    w.close();

    var code = conn.getResponseCode();
    var ins = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
    var text = (ins === null) ? '' : readAll(ins, true);
    if (code < 200 || code >= 300) throw parseError(text, 'Seed TTS HTTP ' + code);
    try {
        return JSON.parse(text);
    } catch (e) {
        throw 'Seed TTS 返回的不是 JSON：' + text.substring(0, 200);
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
                    if (Object.prototype.hasOwnProperty.call(parsed, k)) out[k] = parsed[k];
                }
            }
        } catch (e) { }
    }
    return out;
}

function saveTable(file, table) {
    if (typeof fs !== 'undefined' && fs && typeof fs.writeText === 'function') {
        try { fs.writeText(file, JSON.stringify(table)) } catch (e) { }
    }
}

function loadClones() {
    CLONES = loadTable(CLONE_FILE, CLONES);
    return CLONES;
}

function loadDesigns() {
    DESIGNS = loadTable(DESIGN_FILE, DESIGNS);
    return DESIGNS;
}

/** data URI → { data: base64, format }；http(s) 链接兜底用 ttsrv 下载。 */
function audioInput(url) {
    var m = /^data:audio\/([a-zA-Z0-9.+-]+);base64,([\s\S]*)$/.exec(url);
    if (m) {
        var subtype = m[1].toLowerCase();
        var fmt = subtype === 'mpeg' ? 'mp3' : (subtype === 'x-wav' || subtype === 'wave' ? 'wav' : subtype);
        return { data: m[2], format: fmt };
    }
    var bytes = ttsrv.httpGetBytes(url);
    var b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP);
    var ext = (url.split('?')[0].match(/\.([a-z0-9]+)$/i) || [])[1];
    return { data: b64, format: ext ? ext.toLowerCase() : 'wav' };
}

// ───────────────────────── 合成 ─────────────────────────

/** 返回完整 mp3 的 base64：JSONL 里所有 audio 事件的片段按顺序拼接。 */
function synth(text, voiceId, apikey, cloned, req, tags) {
    req = req || {};
    tags = tags || [];
    // 标签作用于其后的文本；自动朗读按句切片，所以每片都要带一遍。
    var payloadText = tags.length > 0 ? tags.join(' ') + ' ' + text : text;
    // fidelity_boost=true 只支持 36 个标签；检测到扩展标签时自动关掉它，
    // 首包会慢一点，但标签才会真正生效。
    var fidelity = userVar('fidelity_boost') !== 'false';
    for (var t = 0; t < tags.length; t++) {
        if (!TAG_FAST_INDEX[String(tags[t]).toLowerCase()]) { fidelity = false; break; }
    }
    var settings = {
        speed: toSpeed(req.rate),
        volume: toVolume(req.volume),
        pitch: toPitch(req.pitch),
        instructions: [],
        fidelity_boost: fidelity
    };
    var style = userVar('instructions');
    if (style.length > 0) {
        var parts = style.split(/[,，;；]/);
        for (var i = 0; i < parts.length; i++) {
            var s = parts[i].trim();
            if (s.length > 0) settings.instructions.push(s);
        }
    }
    if (cloned) settings.similarity_boost = true;

    var body = {
        text: payloadText,
        model_id: userVar('model_id') || MODEL,
        language_code: userVar('language_code') || 'auto',
        output_format: { format: AUDIO_FORMAT, sample_rate: SAMPLE_RATE, bit_rate: BIT_RATE },
        voice_settings: settings,
        enable_inline_tag: userVar('enable_inline_tag') !== 'false'
    };
    var conn = new java.net.URL(apiRoot() + '/api/v3/text-to-speech/' + encodeURIComponent(voiceId) + '/streaming').openConnection();
    conn.setRequestMethod('POST');
    conn.setDoOutput(true);
    conn.setConnectTimeout(15000);
    conn.setReadTimeout(180000);
    conn.setRequestProperty('X-Api-Key', apikey);
    conn.setRequestProperty('X-Request-Id', requestId());
    conn.setRequestProperty('Content-Type', 'application/json');
    var w = new java.io.OutputStreamWriter(conn.getOutputStream(), 'UTF-8');
    w.write(JSON.stringify(body));
    w.flush();
    w.close();

    var code = conn.getResponseCode();
    var ins = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
    var payload = (ins === null) ? '' : readAll(ins, true);
    if (code < 200 || code >= 300) throw parseError(payload, 'Seed TTS HTTP ' + code);

    var data = '';
    var lines = payload.split('\n');
    for (var j = 0; j < lines.length; j++) {
        var line = lines[j].trim();
        if (line.length === 0 || line.charAt(0) !== '{') continue;
        var ev = null;
        try { ev = JSON.parse(line) } catch (e) { continue }
        if (!ev) continue;
        if (ev.event === 'audio' && ev.audio) data += String(ev.audio);
        if (ev.event === 'error') throw 'Seed TTS 合成失败：' + String(ev.message || JSON.stringify(ev)).substring(0, 200);
    }
    if (data.length === 0) throw 'Seed TTS 没返回音频：' + payload.substring(0, 200);
    return data;
}

var PluginJS = {
    'name': 'Seed TTS 3.0（火山引擎）',
    'id': 'mermergi.tts.seed.tts30',
    'author': 'tts-relay',
    'description': '火山引擎豆包语音 Seed TTS 3.0：预置音色、声音复刻、音色设计与语气/拟声标签（自动注入每段文本）',
    'version': 2,
    'vars': {
        apikey: {
            label: 'API 密钥',
            hint: '火山引擎控制台 → 豆包语音 → API Key，合成/复刻/设计共用',
            loginUrl: 'https://console.volcengine.com/speech/app',
            loginDesc: '在火山引擎豆包语音控制台创建 API Key 后填到这里',
            binding: 'user_input',
            required: true
        },
        endpoint: {
            label: '接口域名',
            hint: '可选。完整根地址（不含路径），留空用北京域名',
            binding: 'user_input',
            required: false,
            default: 'https://voice.cn-beijing.volces.com'
        },
        model_id: {
            label: '模型 ID',
            hint: '可选。需与账号开通能力匹配，留空用 doubao-seed-tts-3.0',
            binding: 'user_input',
            required: false,
            default: 'doubao-seed-tts-3.0'
        },
        language_code: {
            label: '语种代码',
            hint: '可选。auto 自动识别；也可填 zh-CN、en-US、zh-CN-x-sichuan 等方言代码',
            binding: 'user_input',
            required: false,
            default: 'auto'
        },
        instructions: {
            label: '表达指令',
            hint: '可选。逗号或分号分隔，例如「温柔自然,语速稍慢」（voice_settings.instructions）',
            binding: 'user_input',
            required: false
        },
        tone_tags: {
            label: '默认语气标签',
            hint: '可选。如 [happy] 或 开心，逗号分隔最多 3 个；每段文本开头自动加，标签本身不朗读',
            binding: 'user_input',
            required: false
        },
        tone_tags_map: {
            label: '音色专属标签',
            hint: '可选。格式 voice_id=[开心]; 其它音色ID=[耳语]；没匹配的音色用默认语气标签',
            binding: 'user_input',
            required: false
        },
        fidelity_boost: {
            label: '保真优先',
            hint: '可选。默认 true（首包快，只支持 36 个标签）；用扩展标签时会自动改为 false 以支持全部 82 个',
            binding: 'user_input',
            required: false,
            default: 'true'
        },
        enable_inline_tag: {
            label: '解析文本内标签',
            hint: '可选。默认 true；文本里有方括号语法冲突时填 false 关掉标签解析',
            binding: 'user_input',
            required: false,
            default: 'true'
        },
        voice_ids: {
            label: '手动音色 ID',
            hint: '可选。账号里其它音色，格式 voice_id=显示名; voice_id2=名字2',
            binding: 'user_input',
            required: false
        },
        design_speaker_id: {
            label: '设计用音色 ID',
            hint: '可选。音色设计会改写账号下 S_ 开头的预付费音色，填它的 ID；留空不显示设计入口',
            binding: 'user_input',
            required: false
        }
    },
    'getAudioV2': function (req, callback) {
        var apikey = userVar('apikey');
        if (apikey.length === 0) throw '请先在插件配置里填「API 密钥」（火山引擎豆包语音控制台）';
        var text = String(req.text === undefined || req.text === null ? '' : req.text).trim();
        if (text.length === 0) throw '空文本，不合成';
        var voice = String(req.voice === undefined || req.voice === null ? '' : req.voice).trim();
        var clones = loadClones();
        var designs = loadDesigns();
        var cloned = false;
        var voiceId = voice;
        if (voice.length === 0) {
            voiceId = 'multi_female_tuanzi_v3_uranus_bigtts';
        } else if (Object.prototype.hasOwnProperty.call(clones, voice)) {
            voiceId = String(clones[voice].id);
            cloned = true;
        } else if (Object.prototype.hasOwnProperty.call(designs, voice)) {
            voiceId = String(designs[voice].id);
        }
        var tags = toneTagsFor(voice);
        var data = synth(text, voiceId, apikey, cloned, req, tags);
        var bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
        if (bytes === null || bytes.length < 100) throw 'Seed TTS 音频解码失败';
        callback.write(bytes);
        callback.close();
    }
};

var EditorJS = {
    'getAudioSampleRate': function () { return SAMPLE_RATE },

    'getLocales': function () {
        var out = new java.util.LinkedHashMap();
        out.put('zh-CN', '中文');
        out.put('en-US', 'English');
        return out;
    },

    'getVoices': function (locale) {
        var out = {};
        for (var id in PRESET_VOICES) {
            if (Object.prototype.hasOwnProperty.call(PRESET_VOICES, id)) out[id] = PRESET_VOICES[id];
        }
        var manual = userVar('voice_ids');
        var parts = manual.split(';');
        for (var i = 0; i < parts.length; i++) {
            var kv = parts[i].split('=');
            if (kv.length >= 2 && kv[0].trim().length > 0) out[kv[0].trim()] = kv.slice(1).join('=').trim();
        }
        var clones = loadClones();
        for (var name in clones) {
            if (Object.prototype.hasOwnProperty.call(clones, name)) out[name] = name + '（复刻）';
        }
        var designs = loadDesigns();
        for (var dname in designs) {
            if (Object.prototype.hasOwnProperty.call(designs, dname)) out[dname] = dname + '（设计）';
        }
        return out;
    },

    /** 声音复刻：requests = [{ url, name, dedupeKey? }]；宿主已把下载链接转成 data URI。 */
    'cloneVoices': function (requests) {
        var apikey = userVar('apikey');
        if (apikey.length === 0) throw '请先在插件配置里填「API 密钥」（火山引擎豆包语音控制台）';
        var clones = loadClones();
        var out = [];
        var reqs = requests || [];
        for (var i = 0; i < reqs.length; i++) {
            var r = reqs[i] || {};
            var url = String(r.url || '').trim();
            var name = String(r.name || '').trim();
            var dedupeKey = String(r.dedupeKey || '').trim() || url;
            try {
                if (url.length === 0) throw '音频链接为空';
                var hit = '';
                for (var key in clones) {
                    if (Object.prototype.hasOwnProperty.call(clones, key) && clones[key].dedupeKey === dedupeKey) { hit = key; break; }
                }
                if (hit.length > 0) {
                    out.push({ id: hit, name: name.length > 0 ? name : hit, created: false });
                    continue;
                }
                var sample = audioInput(url);
                if (sample.data.length > 14 * 1024 * 1024) throw '参考音频超过 10 MB';
                var customId = 'Custom_' + hash36(dedupeKey).substring(0, 18);
                var resp = postJson('/api/v3/tts/voice_clone', {
                    speaker_id: 'custom_speaker_id',
                    custom_speaker_id: customId,
                    audio: { data: sample.data, format: sample.format },
                    language: 0
                }, apikey, 180000);
                var sid = (resp && resp.speaker_id) ? String(resp.speaker_id) : customId;
                if (name.length === 0) name = sid;
                clones[name] = { id: sid, dedupeKey: dedupeKey };
                saveTable(CLONE_FILE, clones);
                out.push({ id: name, name: name, created: true });
            } catch (e) {
                out.push({ error: String(typeof e === 'object' && e !== null && e.message ? e.message : e) });
            }
        }
        return out;
    },

    /** 音色设计：requests = [{ description, name, previewText? }]。
     * 3.0 的设计接口是改写账号下已有的 S_ 音色（不是新建），
     * 用「设计用音色 ID」变量指定；同一描述只设计一次。 */
    'designVoices': function (requests) {
        var apikey = userVar('apikey');
        if (apikey.length === 0) throw '请先在插件配置里填「API 密钥」（火山引擎豆包语音控制台）';
        var sid = userVar('design_speaker_id');
        if (sid.length === 0) throw '请先在插件配置里填「设计用音色 ID」（账号下 S_ 开头的音色）';
        var designs = loadDesigns();
        var out = [];
        var reqs = requests || [];
        for (var i = 0; i < reqs.length; i++) {
            var r = reqs[i] || {};
            var description = String(r.description || '').trim();
            var name = String(r.name || '').trim();
            try {
                if (description.length === 0) throw '音色描述为空';
                var hit = '';
                for (var key in designs) {
                    if (Object.prototype.hasOwnProperty.call(designs, key) && designs[key].description === description) { hit = key; break; }
                }
                if (hit.length > 0) {
                    out.push({ id: hit, name: name.length > 0 ? name : hit, created: false });
                    continue;
                }
                postJson('/api/v3/tts/voice_design', {
                    speaker_id: sid,
                    text: (String(r.previewText || '').trim() || PREVIEW_TEXT).substring(0, 300),
                    prompt: { text_prompt: description.substring(0, 200) },
                    language: 0
                }, apikey, 180000);
                if (name.length === 0) name = '设计-' + hash36(description).substring(0, 8);
                designs[name] = { id: sid, description: description };
                saveTable(DESIGN_FILE, designs);
                out.push({ id: name, name: name, created: true });
            } catch (e) {
                out.push({ error: String(typeof e === 'object' && e !== null && e.message ? e.message : e) });
            }
        }
        return out;
    },

    'onLoadData': function () { },
    'onVoiceChanged': function () { }
};
