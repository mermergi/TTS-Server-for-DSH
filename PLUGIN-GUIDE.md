# TTS Server 引擎插件编写规则

本仓库的引擎插件同时跑在两个宿主里，写插件必须两边都兼容：

| 宿主 | 运行环境 | 说明 |
|---|---|---|
| TTS Server（安卓 App） | Rhino / Java 桥 | `java.*`、`android.*`、`ttsrv.*` 全真 |
| DSH ttsrv-engine 面板 | Node Worker + vm 沙箱 | `java`/`android`/`fs`/`http` 是 shim；`ttsrv.userVars` 来自面板变量编辑器 |

## 1. 入口约定

```js
var PluginJS = {
    'name': '引擎显示名',
    'id': 'mermergi.tts.<家族>.<型号>',   // 反域名，全仓库唯一
    'author': 'tts-relay',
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
- 音频给 wav 或 mp3 的**原始字节**，宿主自己转 PCM；`getAudioSampleRate` 必须与实际输出一致。
- 语速/音量/音调的宿主档位是 **50 = 正常**（rate/volume/pitch），换算后不支持的参数不要静默吞掉——折进风格指令或明确丢弃。

## 2. 变量声明（vars）

```js
'vars': {
    apikey: {
        label: 'API 密钥',
        hint: '哪里获取、格式是什么',
        loginUrl: 'https://控制台地址',
        loginDesc: '获取步骤一句话',
        binding: 'user_input',
        required: true,                          // 必填 → 面板红标 + missingVars 校验
    },
    endpoint: {
        label: '接口域名',
        hint: '可选。留空用默认值',
        binding: 'user_input',
        required: false,
        default: 'https://api.example.com/v1',   // 默认值：面板显示 + 未填时作为生效值
    },
},
```

规则：

- **必填/可选必须显式声明**（`required: true/false`）。没声明的老插件才回落到 binding 约定（`user_input`/`cookies` 视为必填）——新插件不要依赖这个回落。
- 有出厂默认值的参数写 `default`，代码里留同样的兜底（两边保持一致）。
- `hint` 里写清楚「可选。」开头与否，跟 `required` 对应。
- 变量在面板里可编辑且热重载；引擎每次启动都会拿到最新值（`ttsrv.userVars['key']`）。

## 3. 音色创建钩子（克隆 / 设计 / 未来同类能力）

约定：**在 EditorJS 上声明 `<action>(requests)` 钩子 = 声明一项音色创建能力**。worker 就绪时自动上报 `capabilities`，面板音色页按能力表渲染入口行（每个能力一行：输入字段 + 按钮）。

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

- **返回形状严格对齐**：成功 `{ id, name, created }`（created=false 表示命中已有音色）；失败 `{ error: '用户能看懂的中文' }`。宿主按数组下标对应。
- **同一输入永远同一音色**：去重键必须确定性（URL 哈希、描述哈希都行），先查已有列表，命中直接返回，绝不重复注册/扣费。
- **模型绑定**：注册音色的 `target_model` 必须等于插件自己声明的合成模型；`getVoices` 里按 `target_model`（或 ID 前缀）过滤，别的模型的音色不能混进来。
- **克隆专属**：宿主在调 `cloneVoices` 之前会把 http 链接下载下来、不符合复刻要求的格式转成 WAV（mp3/m4a/aac/flac/达标 wav 原样透传），引擎拿到的一般是 `data:` URI。引擎收到 http 链接时（TTS Server 原生用法）应兜底自行下载转 data URI 再试。
- 无状态服务（如 MiMo：参考音频/描述随请求内联、服务端不存音色 ID）在插件本地存表，见 §4。

## 4. 引擎私有数据持久化

跨重启保存音色表、缓存等：

```js
if (typeof fs !== 'undefined' && fs && typeof fs.writeText === 'function') {
    fs.writeText('my-table.json', JSON.stringify(table))   // DSH：落盘 storeDir/<id>.files.json
}
```

- DSH 宿主：写入即落盘，启动时自动回灌到沙箱 `fs`。
- TTS Server 真机：没有 `fs` 全局，必须 `typeof fs` 守卫，退化为内存表（App 重启丢失，可接受）。
- 文件名带插件前缀，避免撞名（如 `mimo-clones.json`）。

## 5. 双宿主兼容写法

- HTTP：照 `CosyVoice-v3.5-Flash.js` 的 `postJsonAt` 模板——`java.net.URL` + 手动读写流，两个宿主的 shim 都按这套行为实现。
- Base64：`android.util.Base64.encodeToString / decode`（worker 有 shim）。
- `console.log`：真机可能没有，用 `typeof console !== 'undefined'` 守卫，或 `logger`。
- 顶层代码只做声明和常量初始化：导入流程会在沙箱里求值整个文件来读 `vars` 声明，顶层调外部服务/抛错会让元数据解析退化。
- 不要用 Rhino 专有语法之外的东西（ES5 为主），`var` + 函数声明最稳。

## 6. 仓库与部署

- 文件放 `engines/<引擎名>.js`，一个文件一个引擎。
- 改了行为必须 `version` +1，并在提交信息里写清楚接口与行为变化。
- 发布路径：`engines/` 是源；部署 = 覆盖 `/storage/emulated/0/语音引擎/<名>.js` 和 `~/.dsh/ttsrv-engine/<已安装id>.js`（后者是面板「导入引擎」时按内容哈希落下的副本）。
- 面板侧（ttsrv-engine/）改动随仓库一起提交；worker 沙箱 shim 与插件约定是配套的，改约定两边同步。

## 7. 错误信息

- 面向用户的中文短句，说清缺什么/填什么（如「请先在插件配置里填 API 密钥」）。
- 上游错误原样截断带出来（HTTP 码 + 前 300 字），方便定位。
- `cloneVoices/designVoices` 内单条失败不要整体 throw，把那一条变成 `{ error }` 让其它条继续。
