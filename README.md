# TTS-Server-for-DSH

**Import TTS Server (Android TTS app) engine plugins into DeepSeek Harness (DSH) and use them as the read-aloud / text-to-speech synthesis backend.**

把 TTS Server（安卓 TTS 应用）生态的引擎插件导入 DSH，作为语音朗读的合成后端。

## 适配范围

- **仅适配 DSH `0.2.3-alpha.3`**（`engines.dsh: ^0.2.3-alpha.3`），其它版本未验证。
- 需要在 DSH 设置中**开启「语音朗读」实验性插件功能**，否则没有 `textToSpeech` 服务可注册。

## 功能（当前版本）

- **引擎库**：导入 TTS Server 的 JSON 导出包或裸 `.js` 脚本（面板填路径或粘贴）；多引擎共存、点选热切换、变量管理（从代码自动扫描变量名，cookie 支持整段粘贴）、外部文件变更自动重启。
- **音色**：列表搜索 / 收藏 / 逐条试听 / 设为朗读音色；本地缓存避免重复拉取；音色别名（同步到朗读设置菜单）。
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

## 示例引擎（来源于网络）

以下两个引擎插件**收集自网络**（TTS Server 社区分享），仅作为导入示例，版权归原作者所有。

| 文件 | 服务 | 需要的变量 |
|---|---|---|
| `engines/豆包VoiceGenie-官方链路.js` | 豆包 VoiceGenie 官方链路 | `cookie`：登录 doubao.com 后复制的完整 Cookie |
| `engines/CosyVoice-v3.5-Flash.js` | 阿里云百炼 CosyVoice v3.5 Flash | API-KEY（`sk-` 开头）；该模型无系统音色，需在百炼做「声音复刻 / 声音设计」得到 voice_id |

## 文档

- [ttsrv-engine/docs/USAGE.zh.md](ttsrv-engine/docs/USAGE.zh.md) — 使用说明
- [ttsrv-engine/docs/DETAIL.zh.md](ttsrv-engine/docs/DETAIL.zh.md) — 实现细节
