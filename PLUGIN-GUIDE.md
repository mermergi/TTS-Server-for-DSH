# TTS Server 引擎插件编写规则

TTS Server 引擎插件可能跑在两类宿主里，写插件要两边都兼容：

| 宿主 | 运行环境 | 特点 |
|---|---|---|
| TTS Server（安卓 App） | Rhino + Java 桥 | `java.*`、`android.*`、`ttsrv.*` 全真可用 |
| 类 DSH 的 Node 宿主 | Node Worker + vm 沙箱 | `java`/`android`/`fs`/`http` 是 shim；变量值来自宿主的配置界面 |

## 1. 入口约定

```js
var PluginJS = {
    'name': '引擎显示名',
    'id': 'yourname.tts.<家族>.<型号>',   // 反域名，保持唯一
    'author': '作者',
    'description': '一句话说明',
    'version': N,                        // 每次改行为必须递增
    'vars': { ... },                     // 见 §2
    'getAudioV2': function (req, callback) { ... },  // 合成入口（必须）
};

var EditorJS = {
    'getAudioSampleRate': function () { return 24000 },   // 输出采样率
    'getLocales': function () { ... },                    // Java LinkedHashMap 或普通对象
    'getVoices': function (locale) { ... },               // { 音色id: 显示名 }
    'cloneVoices': function (requests) { ... },           // 可选能力钩子，见 §3
    'designVoices': function (requests) { ... },          // 可选能力钩子
    'onLoadData': function () { },                        // 可选
    'onVoiceChanged': function () { },                    // 可选
};
```

- 合成结果：`callback.write(bytes)` + `callback.close()`；出错 `callback.error(信息)` 或直接 throw。
- 音频给 wav 或 mp3 的**原始字节**，PCM 转换交给宿主；`getAudioSampleRate` 必须与实际输出一致。
- 语速/音量/音调的宿主档位是 **50 = 正常**（rate/volume/pitch）。模型不支持的参数不要静默吞掉——能折进风格指令就折进去，不能就明确丢弃。

## 2. 变量声明（vars）

```js
'vars': {
    apikey: {
        label: 'API 密钥',
        hint: '哪里获取、格式是什么',
        loginUrl: 'https://控制台地址',
        loginDesc: '获取步骤一句话',
        binding: 'user_input',
        required: true,                          // 必填 → 宿主标红并校验缺失
    },
    endpoint: {
        label: '接口域名',
        hint: '可选。留空用默认值',
        binding: 'user_input',
        required: false,
        default: 'https://api.example.com/v1',   // 默认值：界面显示 + 未填时作为生效值
    },
},
```

规则：

- **必填/可选必须显式声明**（`required: true/false`）。未声明 `required` 的旧插件可能回落到 binding 约定（`user_input`/`cookies` 视为必填）——新插件不要依赖这个回落。
- 有出厂默认值的参数写 `default`，代码里留同样的兜底，两处保持一致。
- `hint` 是否以「可选。」开头，要与 `required` 对应。
- 变量在宿主界面可编辑且热重载；引擎每次启动都会拿到最新值（`ttsrv.userVars['key']`）。

## 3. 音色创建钩子（克隆 / 设计 / 同类能力）

约定：**在 EditorJS 上声明 `<action>(requests)` 钩子 = 声明一项音色创建能力**。宿主自动发现这些钩子并在音色页渲染对应的输入行；新增一种创建方式就是「加一个钩子」，宿主无需改动。

```js
'cloneVoices': function (requests) {
    // requests = [{ url, name, lang?, dedupeKey? }]
    //   url 通常已是 data URI（宿主已下载并规范化格式）；
    //   dedupeKey 是去重键（通常为原始链接）。
    // 返回 [{ id, name, created }] 或 [{ error }]，与 requests 一一对应。
},
'designVoices': function (requests) {
    // requests = [{ description, name, ... }]
},
```

规则：

- **返回形状严格对齐**：成功 `{ id, name, created }`（`created: false` 表示命中已有音色）；失败 `{ error: '用户能看懂的中文' }`。宿主按数组下标对应，不要多返回少返回。
- **同一输入永远同一音色**：去重键必须确定性（URL 哈希、描述哈希都行），先查已有列表，命中直接返回，绝不重复注册/扣费。
- **模型绑定**：注册音色的 `target_model` 必须等于插件自己声明的合成模型；`getVoices` 里按 `target_model`（或 ID 前缀约定）过滤，其它模型的音色不能混进列表。
- **克隆专属**：支持该约定的宿主会在调 `cloneVoices` 之前把 http 链接下载下来、把不符合复刻要求的格式转成 WAV（mp3/m4a/aac/flac/达标 wav 原样透传），引擎拿到的一般是 `data:` URI；`dedupeKey` 保持为原始链接。引擎自己收到 http 链接时（宿主没做预处理的场景）应兜底下载转 data URI 再试。
- 无状态服务（参考音频/描述随每次请求内联、服务端不存音色 ID）在插件本地存「名字 → 样本/描述」表，见 §4。

## 4. 引擎私有数据持久化

```js
if (typeof fs !== 'undefined' && fs && typeof fs.writeText === 'function') {
    fs.writeText('my-table.json', JSON.stringify(table))   // 有 fs 的宿主：落盘，重启回灌
}
```

- 提供 `fs` shim 的宿主：写入即落盘，启动时自动回灌。
- 没有 `fs` 的宿主（如 TTS Server 真机）：必须 `typeof fs` 守卫，退化为内存表。
- 文件名带插件前缀，避免与其它插件撞名。

## 5. 双宿主兼容写法

适用于云端服务插件和需要跑在 TTS Server 真机上的老插件：

- HTTP：用 `java.net.URL` + 手动读写流的同步模板（参照仓库里现有引擎的 `postJsonAt`），两个宿主的 shim 都按这套行为实现。
- Base64：`android.util.Base64.encodeToString / decode`（有 shim 的宿主同样支持）。
- `console.log`：真机可能没有，用 `typeof console !== 'undefined'` 守卫。
- 顶层代码只做声明和常量初始化：导入流程可能在沙箱里求值整个文件来读取 `vars` 声明，顶层调外部服务或抛错会让元数据解析退化。
- 用 ES5 为主的写法（`var` + 函数声明），避免宿主引擎不支持的新语法。

## 6. PC 宿主专用写法（本地模型）

本地模型（GPT-SoVITS、Fish-Speech、IndexTTS、CosyVoice、vits-simple-api、VoiceStudio 等）只在 DSH PC 端跑，不必维护双宿主兼容层：

- HTTP 直接用宿主沙箱提供的 `http.get(url, headers)` / `http.post(url, body, headers)`，返回 `{ status, text(), json(), bytes() }`；音频字节是 `Uint8Array`，`callback.write()` 直接吃，不用 `java.net` 桥和逐字节读。
- 私有数据用 `fs.readText` / `fs.writeText` 落盘，读时 `try/catch` 兜住空文件即可，不需要 `typeof fs` 守卫。
- 需要 multipart（CosyVoice 的 `prompt_wav`、Fish-Speech/VoiceStudio 的克隆上传）时，用 `utf8Bytes`/`b64Bytes`/`joinBytes` 拼出 `Uint8Array` 作为 `http.post` 的 body，并带 `Content-Type: multipart/form-data; boundary=...`。vm 沙箱没有 `TextEncoder`/`atob`/`Buffer`，编码函数要自己写。
- 服务返回裸 PCM s16le（如 CosyVoice 本地 FastAPI）时，插件自己补 44 字节 WAV 头；`sample_rate` 用变量暴露，避免变调。
- `getLocales()` 返回普通对象即可，不用 `java.util.LinkedHashMap`。
- 顶部仍只做声明和常量初始化，变量仍走 `vars` 声明；本地服务超时受宿主同步 HTTP 桥约束，长文本 CPU 推理可能超时，建议短句或 GPU。

## 7. 版本与提交

- 每个引擎一个文件；改了行为必须 `version` +1，提交信息写清接口与行为变化。
- 随 bundle 分发的示例引擎放在 `ttsrv-engine/engines/`，并列入 `package.json` 的 `files`。新增或更新这些文件后要 bump bundle 版本，`index.js` 才会按新版本重新入库。
- 涉及 §3/§4 约定的改动要与宿主实现同步评审——钩子签名、去重语义、持久化行为是配套的。
- 部署方式由具体宿主决定（App 内导入 / 宿主面板导入），本仓库只管源文件。

## 8. 错误信息

- 面向用户的中文短句，说清缺什么、填什么（如「请先在插件配置里填 API 密钥」）。
- 上游错误原样截断带出来（HTTP 码 + 前 300 字），方便定位。
- 批量钩子（cloneVoices/designVoices）里单条失败不要整体 throw，把那一条变成 `{ error }` 让其它条继续。
