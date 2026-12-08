# AI 面试助手

面向个人的面试准备和问答工作台。当前提供简历、岗位、公开面经题库、模型中心、手动面试问答、浏览器本机音频转写和复盘。桌面采音、模拟面试、OCR 和个人文档知识库不在当前版本中。

## 本地运行

使用 `uv` 管理 Python 和依赖。项目默认使用 Python 3.13；`uv.lock` 固定依赖版本。

```sh
uv sync --locked
uv run --locked uvicorn interview.app:app --host 127.0.0.1 --port 8010
```

打开 `http://127.0.0.1:8010` 注册本地账号。模型中心按「供应商 → 模型 → 业务路由」配置，先在 Playground 测试再提交真实简历。当前只支持 OpenAI Compatible Chat Completions，模型名按供应商实际配置填写。

新增模型时，可先选择供应商，再用「获取供应商模型」从其 `GET /models` 接口读取模型 ID。不支持列表接口时仍可手动填写；出现在列表中不代表该模型支持文本对话或流式输出。

可使用 `INTERVIEW_PROVIDER_HOSTS`（逗号分隔的域名）由部署者配置额外可信 HTTPS 供应商。启用该项等于允许应用向这些域名发请求并传输所选模型的上下文，仅加入自己信任的域名。请求不跟随重定向。

默认 SQLite 文件和本地生成的加密密钥保存在用户数据目录（`$XDG_DATA_HOME/interview-assistant` 或 `~/.local/share/interview-assistant`）。可设置 `INTERVIEW_DATA_DIR` 与 `INTERVIEW_SECRET_KEY`（Fernet key）管理数据和密钥；请勿放进 Web 根目录，更换密钥会导致旧 API Key 无法解密。当前版本用于本地或受限网络试用，不宜直接暴露公网。

## 音频转写

在允许使用和录音的会议或模拟面试中，通过受支持的 Chromium 浏览器打开 HTTPS 或 `localhost`。在面试工作台选择麦克风或会议标签页音频，再点击「开始转写」。选择会议标签页时需在浏览器弹窗中打开该标签页的音频共享。

「浏览器本机」需要支持所选语言的本机语音识别，首次使用可能下载语言包；此模式不上传音频。

不支持本机识别时，可在「模型中心 → 模型」新增类型为「语音转写（ASR）」的模型，再到「业务路由 → 语音转写」绑定。支持两种协议：

- **阿里云百炼 · 实时 WebSocket**：使用百炼控制台给出的 HTTPS 业务空间地址和该地域的 API Key。持续面试转写优先选 `qwen-audio-3.1-asr-flash-streaming`；短段语音可选 `qwen-audio-3.1-asr-flash-message`，应用会开启中间结果。已有 `fun-asr-realtime` 仍可使用。专属域名须在 `INTERVIEW_PROVIDER_HOSTS` 追加其完整主机名。只绑定主模型；应用用同一主机的 `/api-ws/v1/inference` 发送音频，边说边显示临时结果，停止后等待最后一句。
- **OpenAI 兼容 · 分段上传**：供应商须支持 `/audio/transcriptions`，模型 ID 按供应商实际配置填写。每约 3 秒转写一个有声片段；停止会丢弃尚未发送的片段。

回到面试页选择「服务端 ASR」，开始前会显示音频接收方。点击「开始转写」并授权音频来源后即可使用，应用不保存原始音频。

选择「服务端 ASR」时默认开启「转写后自动回答」，可取消勾选。问句和陈述句定稿后均可发送给回答模型。百炼未及时返回句末标记时，连续 1.4 秒没有更新的转写也可提交；后续重复定稿不会再次触发。模型正在作答时只保留最近一条待答转写。「填入问题」只取最新定稿或已稳定的转写，不会带上旧句。采音仍需 HTTPS 或 `localhost`（可用 SSH 转发连接远程服务）；原生会议客户端的系统回放音频不在浏览器模式的支持范围内。

## 面试题库

应用启动时会把 `interview/data/interview_bank.json` 中的整理题目，以及 `interview/data/offerseed_experiences.json` 中来自 [offerseed 面经合集](https://offerseed.github.io/interview-experience/) 的 24 篇真实面经写入 SQLite。题库按问题、标签、角色和岗位上下文做轻量检索，回答时只注入相关的少量条目，并把引用 ID 保存到问答记录。参考要点用于补充技术检查项，不会作为候选人的个人经历；原站未记录的回答不会被补写成候选人事实。

「面试题库」页面分为「整理参考」和「真实面经」两栏，支持按关键词和分类浏览。真实面经保留公司、岗位、轮次、原题、原站记录的回答、总结和原文链接。题目线索来自公开面经，整理要点由本项目维护，不替代候选人的真实项目事实或目标公司的正式面试信息。

## 验证

```sh
uv run --locked python -m unittest discover -s tests -v
node --check web/app.js
node tests/test_audio.js
```

自动化测试不会调用真实供应商。分阶段范围与验收见 [实施计划](docs/implementation-plan.md)。
