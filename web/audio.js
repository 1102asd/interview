"use strict";

const interviewAudio = (() => {
  let owner = null;
  let request = null;
  let transcript = "";
  let interim = "";
  let status = "";
  let source = "microphone";
  let language = "zh-CN";
  const maxLength = 6000;
  const text = () => `${transcript}${interim}`.slice(-maxLength);
  const recognition = () => window.SpeechRecognition || window.webkitSpeechRecognition;
  const supported = () => {
    const Recognition = recognition();
    return window.isSecureContext && navigator.mediaDevices && Recognition &&
      "processLocally" in Recognition.prototype && typeof Recognition.available === "function";
  };
  const update = () => {
    const panel = document.querySelector("#interview-audio");
    if (!panel) return;
    const display = supported() && (source !== "tab" || Boolean(navigator.mediaDevices.getDisplayMedia));
    panel.querySelector("[data-audio-source]").value = source;
    panel.querySelector("[data-audio-language]").value = language;
    panel.querySelector("[data-audio-source]").disabled = Boolean(request);
    panel.querySelector("[data-audio-language]").disabled = Boolean(request);
    panel.querySelector('[data-action="audio-start"]').disabled = !display || Boolean(request);
    panel.querySelector('[data-action="audio-stop"]').disabled = !request;
    panel.querySelector('[data-action="audio-use"]').disabled = !text().trim();
    panel.querySelector("[data-audio-text]").textContent = text();
    panel.querySelector("[data-audio-status]").textContent = status || (!window.isSecureContext ?
      "音频需要 HTTPS 或 localhost" : !supported() ? "当前浏览器不支持本机语音转写" :
        !display ? "当前浏览器不支持共享标签页音频" : "未采集");
  };
  const release = stream => stream?.getTracks().forEach(track => track.stop());

  function stop(message="已停止采集") {
    const active = request;
    request = null;
    if (active) {
      try { active.recognizer?.abort(); } catch { /* Already stopped. */ }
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
    source = "microphone";
    language = preferredLanguage === "English" ? "en-US" : "zh-CN";
    update();
  }

  async function start() {
    if (!supported() || !owner || request) return;
    const active = {};
    request = active;
    transcript = "";
    interim = "";
    status = "等待音频授权…";
    update();
    try {
      const stream = await (source === "tab" ?
        navigator.mediaDevices.getDisplayMedia({video:{displaySurface:"browser"},audio:true,systemAudio:"exclude",
          windowAudio:"exclude",selfBrowserSurface:"exclude"}) :
        navigator.mediaDevices.getUserMedia({audio:true,video:false}));
      if (request !== active) { release(stream); return; }
      active.stream = stream;
      const surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
      if (source === "tab" && surface && surface !== "browser") {
        stop("请选择会议标签页，不要选择整个屏幕或窗口");
        return;
      }
      const track = stream.getAudioTracks()[0];
      if (!track) { stop("未共享音频，请勾选共享标签页音频"); return; }
      stream.getTracks().forEach(item => item.addEventListener("ended", () => {
        if (request === active) stop("音频来源已停止");
      }, {once:true}));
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
      engine.onstart = () => {
        if (request !== active) return;
        status = source === "tab" ? "正在转写标签页音频" : "正在转写麦克风";
        update();
      };
      engine.onresult = event => {
        if (request !== active) return;
        interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const phrase = result[0]?.transcript || "";
          if (result.isFinal) transcript = `${transcript}${phrase} `.slice(-maxLength);
          else interim += phrase;
        }
        update();
      };
      engine.onerror = event => {
        if (request !== active) return;
        stop(event.error === "no-speech" ? "没有检测到语音，采集已停止" :
          event.error === "language-not-supported" ? "所选语言不支持本机转写" : "语音转写失败，采集已停止");
      };
      engine.onend = () => { if (request === active) stop(); };
      status = "正在启动语音转写…";
      update();
      engine.start(track);
    } catch (error) {
      if (request === active) stop(error.name === "NotAllowedError" ? "未授权音频采集" : "无法启动音频采集");
    }
  }

  return {selectInterview, update, start, stop, text, controls: (name,value) => {
    if (request) return;
    if (name === "source") source = value;
    else if (name === "language") language = value;
    status = "";
    update();
  }};
})();
