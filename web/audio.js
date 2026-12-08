"use strict";

const interviewAudio = (() => {
  let owner = null;
  let request = null;
  let transcript = "";
  let interim = "";
  let status = "";
  let source = "microphone";
  let language = "zh-CN";
  let mode = "local";
  let destination = null;
  let automatic = false;
  let pending = "";
  let lastSubmitted = "";
  let lastSubmittedAt = 0;
  let onQuestion = () => {};
  const AudioEngine = window.AudioContext;
  const maxLength = 6000;
  const settleDelay = 1400;
  const terms = [
    [/\blang\s*chain\b/gi,"LangChain"], [/\blang\s*graph\b/gi,"LangGraph"],
    [/\bdeep\s*seek\b/gi,"DeepSeek"], [/\bchat\s*gpt\b/gi,"ChatGPT"],
    [/\bopen\s*ai\b/gi,"OpenAI"], [/\bnode\s*js\b/gi,"Node.js"],
    [/\bnext\s*js\b/gi,"Next.js"], [/\btype\s*script\b/gi,"TypeScript"],
    [/\bjava\s*script\b/gi,"JavaScript"], [/\bpostgre\s*sql\b/gi,"PostgreSQL"],
    [/\bmongo\s*db\b/gi,"MongoDB"], [/\bredis\b/gi,"Redis"], [/\bkafka\b/gi,"Kafka"],
    [/\bdocker\b/gi,"Docker"], [/\bkubernetes\b/gi,"Kubernetes"], [/\bk8s\b/gi,"K8s"],
    [/\bgrpc\b/gi,"gRPC"], [/\bhttp\s*s\b/gi,"HTTPS"], [/\bkv\s*cache\b/gi,"KV Cache"],
    [/\brag\b/gi,"RAG"], [/\bllm\b/gi,"LLM"], [/\bmcp\b/gi,"MCP"],
  ];
  const normalize = value => {
    let text = String(value || "");
    for (const [pattern,term] of terms) text = text.replace(pattern,term);
    return text.replace(/[ \t]+/g," ").trim();
  };
  const text = () => interim || transcript;
  const questionText = () => transcript;
  const keyFor = value => value.toLowerCase().replace(/[\s\p{P}]+/gu,"");
  function markSubmitted(value) {
    lastSubmitted = keyFor(value);
    lastSubmittedAt = Date.now();
    if (keyFor(pending) === lastSubmitted) pending = "";
  }
  function finalText(value, submit=true) {
    value = normalize(value);
    if (!value) return;
    transcript = value.slice(0,maxLength);
    interim = "";
    const repeated = keyFor(transcript) === lastSubmitted && Date.now() - lastSubmittedAt < 12000;
    if (submit && automatic && request && !request.finishTimer && !repeated) {
      pending = transcript;
      onQuestion();
      return true;
    }
    return false;
  }

  function liveText(active, value, final) {
    if (typeof value !== "string") return;
    value = normalize(value);
    if (!value) return;
    const previous = interim;
    const key = keyFor(value);
    const promoted = active.promoted;
    const sameUtterance = promoted && key && (key.startsWith(promoted) || promoted.startsWith(key));
    if (final) {
      clearTimeout(active.settleTimer);
      const submitted = sameUtterance && active.promotedSubmitted;
      active.promoted = "";
      finalText(value,!submitted);
    } else {
      interim = value;
      if (value === previous || sameUtterance) return;
      clearTimeout(active.settleTimer);
      active.settleTimer = setTimeout(() => {
        if (request !== active || active.finishTimer || interim !== value) return;
        active.promoted = key;
        active.promotedSubmitted = finalText(value);
        update();
      },settleDelay);
    }
  }
  const recognition = () => window.SpeechRecognition || window.webkitSpeechRecognition;
  const localSupported = () => {
    const Recognition = recognition();
    return window.isSecureContext && navigator.mediaDevices && Recognition &&
      "processLocally" in Recognition.prototype && typeof Recognition.available === "function";
  };
  const supported = () => window.isSecureContext && navigator.mediaDevices &&
    (mode === "local" ? localSupported() : destination && AudioEngine && window.AudioWorkletNode);
  const update = () => {
    const panel = document.querySelector("#interview-audio");
    if (!panel) return;
    const display = supported() && (source !== "tab" || Boolean(navigator.mediaDevices.getDisplayMedia));
    panel.querySelector("[data-audio-source]").value = source;
    panel.querySelector("[data-audio-language]").value = language;
    panel.querySelector("[data-audio-mode]").value = mode;
    panel.querySelector("[data-audio-auto]").checked = automatic;
    const disclosure = panel.querySelector("[data-audio-disclosure]");
    const hosts = (request?.destination || destination)?.hosts;
    const transfer = mode === "server" && hosts?.length ? `音频接收方：${hosts.join("、")}。` : "";
    disclosure.textContent = `${transfer}${automatic ? "定稿转写会发送给当前回答模型。" : ""}`;
    disclosure.hidden = !disclosure.textContent;
    panel.querySelector("[data-audio-source]").disabled = Boolean(request);
    panel.querySelector("[data-audio-language]").disabled = Boolean(request);
    panel.querySelector("[data-audio-mode]").disabled = Boolean(request);
    panel.querySelector('[data-action="audio-start"]').disabled = !display || Boolean(request);
    panel.querySelector('[data-action="audio-stop"]').disabled = !request;
    panel.querySelector('[data-action="audio-use"]').disabled = !questionText();
    panel.querySelector("[data-audio-text]").textContent = text();
    panel.querySelector("[data-audio-status]").textContent = status || (!window.isSecureContext ?
      "音频需要 HTTPS 或 localhost" : mode === "server" && !destination ? "请先配置「语音转写」路由" :
        !supported() ? (mode === "local" ? "本机转写不可用，可选择服务端 ASR" : "当前浏览器不支持音频采集") :
        !display ? "当前浏览器不支持共享标签页音频" : "未采集");
  };
  const release = stream => stream?.getTracks().forEach(track => track.stop());

  function stop(message="已停止采集") {
    const active = request;
    request = null;
    pending = "";
    if (active) {
      try { active.recognizer?.abort(); } catch { /* Already stopped. */ }
      active.abort?.abort();
      clearTimeout(active.finishTimer);
      clearTimeout(active.settleTimer);
      clearTimeout(active.restartTimer);
      active.socket?.close();
      if (active.node) active.node.port.onmessage = null;
      active.context?.close().catch(() => {});
      release(active.stream);
    }
    status = message;
    update();
  }

  function selectInterview(id, preferredLanguage) {
    if (id === owner) return;
    stop("");
    owner = id;
    transcript = "";
    interim = "";
    lastSubmitted = "";
    lastSubmittedAt = 0;
    source = "microphone";
    mode = localSupported() ? "local" : "server";
    automatic = mode === "server";
    language = preferredLanguage === "English" ? "en-US" : "zh-CN";
    update();
  }

  function wav(frame, rate) {
    const bytes = new ArrayBuffer(44 + frame.byteLength);
    const header = new DataView(bytes);
    const ascii = (at, word) => [...word].forEach((letter,i) => header.setUint8(at+i,letter.charCodeAt(0)));
    ascii(0,"RIFF"); header.setUint32(4,bytes.byteLength-8,true); ascii(8,"WAVE");
    ascii(12,"fmt "); header.setUint32(16,16,true); header.setUint16(20,1,true); header.setUint16(22,1,true);
    header.setUint32(24,rate,true); header.setUint32(28,rate*2,true);
    header.setUint16(32,2,true); header.setUint16(34,16,true);
    ascii(36,"data"); header.setUint32(40,frame.byteLength,true);
    new Int16Array(frame).forEach((sample,i) => header.setInt16(44+i*2,sample,true));
    return bytes;
  }

  async function startRemote(active, track) {
    const context = active.context;
    await context.audioWorklet.addModule("/assets/audio-worklet.js");
    await context.resume();
    if (request !== active) return;
    const input = context.createMediaStreamSource(new MediaStream([track]));
    const node = active.node = new window.AudioWorkletNode(context,"interview-pcm", {channelCount:1});
    const queue = [];
    let sending = false;
    node.port.onmessage = async event => {
      if (request !== active) return;
      if (queue.length >= 3) { stop("转写响应过慢，采集已停止"); return; }
      queue.push(event.data);
      if (sending) return;
      sending = true;
      try {
        while (request === active && queue.length) {
          const response = await fetch(`/api/interviews/${encodeURIComponent(active.owner)}/transcribe?language=${language.slice(0,2)}`, {
            method:"POST", signal:active.abort.signal,
            headers:{"Content-Type":"audio/wav","X-ASR-Consent":active.destination.token},
            body:wav(queue.shift(),context.sampleRate),
          });
          const result = await response.json().catch(() => ({}));
          if (request !== active) return;
          if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : `转写失败（${response.status}）`);
          if (result.text) finalText(result.text);
          update();
        }
      } catch (error) {
        if (request === active) stop(error.message);
      } finally {
        sending = false;
      }
    };
    input.connect(node).connect(context.destination);
    status = "正在采集并分段转写";
    update();
  }

  async function startLive(active, track) {
    const context = active.context;
    await context.audioWorklet.addModule("/assets/audio-worklet.js");
    await context.resume();
    if (request !== active) return;
    if (context.sampleRate !== 16000) { stop("当前设备未能启用 16 kHz 音频"); return; }
    const url = new URL(`/api/interviews/${encodeURIComponent(active.owner)}/transcribe/live`,window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = active.socket = new WebSocket(url);
    status = "正在连接百炼实时转写…";
    update();
    socket.onopen = () => {
      if (request === active) socket.send(JSON.stringify({language:language.slice(0,2),consent:active.destination.token}));
    };
    socket.onmessage = event => {
      if (request !== active) return;
      const result = JSON.parse(event.data);
      if (result.type === "error") { stop(result.message); return; }
      if (result.type === "ready" && !active.node) {
        const input = context.createMediaStreamSource(new MediaStream([track]));
        const node = active.node = new window.AudioWorkletNode(context,"interview-pcm", {
          channelCount:1, processorOptions:{realtime:true},
        });
        node.port.onmessage = frame => {
          if (request !== active || active.finishTimer || socket.readyState !== WebSocket.OPEN) return;
          if (socket.bufferedAmount > 128000) { stop("转写连接过慢，采集已停止"); return; }
          socket.send(frame.data);
        };
        input.connect(node).connect(context.destination);
        status = "正在实时转写";
      } else if (result.type === "text") {
        liveText(active,result.text,result.final);
      }
      update();
    };
    socket.onerror = () => { if (request === active) stop("无法连接实时转写"); };
    socket.onclose = () => { if (request === active) stop(active.finishTimer ? "已停止采集" : "实时转写连接已关闭"); };
  }

  function finish() {
    const active = request;
    if (!active?.node || active.socket?.readyState !== WebSocket.OPEN) { stop(); return; }
    if (active.finishTimer) return;
    clearTimeout(active.settleTimer);
    active.finishTimer = setTimeout(() => { if (request === active) stop(); }, 11000);
    active.socket.send("finish");
    release(active.stream);
    status = "已停止采集，等待最后一段文字…";
    update();
  }

  async function start() {
    if (!supported() || !owner || request) return;
    const remote = mode === "server";
    const active = {owner, destination};
    request = active;
    transcript = "";
    interim = "";
    status = "等待音频授权…";
    update();
    try {
      if (remote) {
        active.abort = new AbortController();
        active.context = new AudioEngine({sampleRate:16000});
      }
      const audioConstraints = {
        channelCount:{ideal:1}, sampleRate:{ideal:16000}, echoCancellation:source === "microphone",
        noiseSuppression:true, autoGainControl:true,
      };
      const stream = await (source === "tab" ?
        navigator.mediaDevices.getDisplayMedia({video:{displaySurface:"browser"},audio:true,systemAudio:"exclude",
          windowAudio:"exclude",selfBrowserSurface:"exclude"}) :
        navigator.mediaDevices.getUserMedia({audio:audioConstraints,video:false}));
      if (request !== active) { release(stream); return; }
      active.stream = stream;
      const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
      if (source === "tab" && surface && surface !== "browser") {
        stop("请选择会议标签页，不要选择整个屏幕或窗口");
        return;
      }
      const track = stream.getAudioTracks()[0];
      if (!track) { stop("未共享音频，请勾选共享标签页音频"); return; }
      active.track = track;
      if (source === "tab" && track.applyConstraints) {
        track.applyConstraints({channelCount:1, echoCancellation:false, noiseSuppression:true,
          autoGainControl:true}).catch(() => {});
      }
      stream.getTracks().forEach(item => item.addEventListener("ended", () => {
        if (request === active) stop("音频来源已停止");
      }, {once:true}));
      if (remote) {
        await (active.destination.protocol === "dashscope" ? startLive(active,track) : startRemote(active,track));
        return;
      }
      const Recognition = recognition();
      const options = {langs:[language],processLocally:true};
      const availability = await Recognition.available(options);
      if (request !== active) return;
      if (availability === "downloadable" || availability === "downloading") {
        status = "正在准备本机语言包…";
        update();
        if (!await Recognition.install(options)) {
          if (request === active) stop("本机语言包安装失败");
          return;
        }
      } else if (availability !== "available") {
        stop("所选语言没有可用的本机语言包");
        return;
      }
      if (request !== active) return;
      const engine = new Recognition();
      active.recognizer = engine;
      engine.lang = language;
      engine.processLocally = true;
      engine.continuous = true;
      engine.interimResults = true;
      engine.maxAlternatives = 1;
      if ("phrases" in engine && window.SpeechRecognitionPhrase) {
        try {
          engine.phrases = ["LangChain","LangGraph","DeepSeek","ChatGPT","OpenAI","Redis","Kafka",
            "Docker","Kubernetes","gRPC","KV Cache","RAG","LLM","MCP"]
            .map(phrase => new window.SpeechRecognitionPhrase(phrase,5));
        } catch { /* Phrase biasing is optional. */ }
      }
      active.restarts = 0;
      const restart = () => {
        if (request !== active) return;
        if (active.restarts >= 5) { stop("连续多次未识别到语音，采集已停止"); return; }
        active.restarts++;
        status = "正在自动恢复转写…";
        update();
        active.restartTimer = setTimeout(() => {
          if (request !== active) return;
          try { engine.start(active.track); }
          catch { stop("语音转写自动恢复失败，采集已停止"); }
        },250);
      };
      engine.onstart = () => {
        if (request !== active) return;
        status = source === "tab" ? "正在转写标签页音频" : "正在转写麦克风";
        update();
      };
      engine.onresult = event => {
        if (request !== active) return;
        active.restarts = 0;
        interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const phrase = result[0]?.transcript || "";
          if (result.isFinal) finalText(phrase);
          else interim += phrase;
        }
        update();
      };
      engine.onerror = event => {
        if (request !== active) return;
        if (event.error === "phrases-not-supported" && engine.phrases?.length) {
          engine.phrases = [];
          return;
        }
        if (event.error === "no-speech") {
          status = "等待语音…";
          update();
          return;
        }
        stop(event.error === "language-not-supported" ? "所选语言不支持本机转写" : "语音转写失败，采集已停止");
      };
      engine.onend = () => { if (request === active) restart(); };
      status = "正在启动语音转写…";
      update();
      engine.start(track);
    } catch (error) {
      if (request === active) stop(error.name === "NotAllowedError" ? "未授权音频采集" : "无法启动音频采集");
    }
  }

  return {selectInterview, update, start, stop, finish, text, questionText, markSubmitted,
    takeQuestion: () => { const question = pending; pending = ""; return question; },
    onQuestion: handler => { onQuestion = handler; },
    setAutomatic: value => { automatic = value; if (!value) pending = ""; update(); },
    setDestination: value => { destination = value; update(); }, controls: (name,value) => {
    if (request) return;
    if (name === "source") source = value;
    else if (name === "language") language = value;
    else if (name === "mode" && mode !== value) {
      mode = value;
      automatic = mode === "server";
      pending = "";
    }
    status = "";
    update();
  }};
})();
