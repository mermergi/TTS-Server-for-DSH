# TTS-Server-for-DSH

**Import TTS Server (Android TTS app) engine plugins into DeepSeek Harness (DSH) and use them as the read-aloud / text-to-speech synthesis backend.**

把 TTS Server（安卓 TTS 应用）生态的引擎插件导入 DSH，作为语音朗读的合成后端。

## 适配范围

- **仅适配 DSH `0.2.3-alpha.3`**（`engines.dsh: ^0.2.3-alpha.3`），其它版本未验证。
- 需要在 DSH 设置中**开启「语音朗读」实验性插件功能**，否则没有 `textToSpeech` 服务可注册。

## 功能（当前版本）

- **引擎库**：导入 TTS Server 的 JSON 导出包或裸 `.js` 脚本（面板填路径或粘贴）；多引擎共存、点选热切换、变量管理（读取插件声明的 `vars`——必填/可选区分、默认值显示并作为生效值；旧插件的变量名从代码扫描）、外部文件变更自动重启。
- **音色**：列表搜索 / 收藏 / 逐条试听 / 设为朗读音色；本地缓存避免重复拉取；音色别名（同步到朗读设置菜单）。
- **音色创建**：按插件声明的能力钩子渲染入口——`cloneVoices`（音色克隆，支持任意下载链接，宿主自动下载并做格式规范化）与 `designVoices`（声音设计）；同一段输入只注册一次；引擎私有数据跨重启持久化。
- **朗读偏好**：语速 0.20–2.00、音量 0.50–3.00（热生效）；回复结束提示音（内置合成叮咚 / 上传自定义音频）。
- **流式自动朗读**：回复还在生成时就开始边合成边播放；Markdown 清洗（代码块/表格/图片/链接/公式跳过）；按句子切分（≥50 字出首片、≤160 字强切），每 ~600ms 推一段微型 WAV，首声等待大幅缩短；子代理与被取消的回合不读。
- **合成缓存**：内存 LRU 100 条 + 磁盘镜像 200 条，重读同文本即时回放、不重复调引擎。
- **自动备用引擎**：连续 3 次合成失败自动切到下一个就绪引擎并热重载。
- **替换规则**：面板逐条编辑 + 批量导入，自动识别常见格式（Legado 替换净化 / TTS Server 导出 JSON、Legado `正则##替换`、ag2s 纠正词典 `词=读法`、Excel Tab/逗号两列）；读法留空 = 不读；`@js:` 脚本规则自动跳过。
- **运行状态**：面板实时显示缓存命中、失败连击、引擎切换记录。

## 安装

1. 把 `ttsrv-engine/` 放入 DSH 插件目录（或在插件管理中安装），重启 DSH。
2. DSH 设置里开启语音朗读（实验性）功能，再次重启。
3. 打开侧边栏「TTS 引擎」面板 → 导入引擎 → 选 `engines/` 下的文件。
4. 在引擎变量里填自己的凭证（见下）。

## 示例引擎

| 文件 | 服务 | 需要的变量 |
|---|---|---|
| `engines/豆包VoiceGenie-官方链路.js` | 豆包 VoiceGenie 官方链路（收集自网络，版权归原作者） | `cookie`：登录 doubao.com 后复制的完整 Cookie |
| `engines/CosyVoice-v3.5-Flash.js` | 阿里云百炼 CosyVoice v3.5 Flash | API-KEY（`sk-` 开头）；无系统音色，用音色页的「克隆 / 设计」入口创建，或直接填 voice_id |
| `engines/MiMo-v2.5-TTS.js` | 小米 MiMo V2.5 TTS（预置音色 / 音色设计 / 音色克隆） | API 密钥（platform.xiaomimimo.com，TTS 系列限时免费） |
| `engines/Seed-TTS-3.0.js` | 火山引擎豆包语音 Seed TTS 3.0（预置音色 / 声音复刻 / 音色设计 / 语气标签） | API 密钥（火山引擎控制台 → 豆包语音）；音色设计另需填 S_ 开头的音色 ID |

写新插件照 [PLUGIN-GUIDE.md](PLUGIN-GUIDE.md) 的规则来。

## 文档

- [ttsrv-engine/docs/USAGE.zh.md](ttsrv-engine/docs/USAGE.zh.md) — 使用说明
- [ttsrv-engine/docs/DETAIL.zh.md](ttsrv-engine/docs/DETAIL.zh.md) — 实现细节
- [PLUGIN-GUIDE.md](PLUGIN-GUIDE.md) — 引擎插件编写规则（双宿主兼容、能力钩子、变量声明）
