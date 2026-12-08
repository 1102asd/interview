"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const script = fs.readFileSync(require("node:path").join(__dirname, "../web/audio.js"), "utf8");

function setup(secure = true, remote = false) {
  const elements = new Map();
  const panel = {querySelector: key => {
    if (!elements.has(key)) elements.set(key, {});
    return elements.get(key);
  }};
  const audio = {stopped: false, stop() { this.stopped = true; }, addEventListener() {}};
  const video = {...audio, getSettings: () => ({displaySurface:"browser"})};
  const micStream = {getAudioTracks:()=>[audio], getVideoTracks:()=>[], getTracks:()=>[audio]};
  const tabStream = {getAudioTracks:()=>[audio], getVideoTracks:()=>[video], getTracks:()=>[audio,video]};
  const calls = [];
  let engine;
  let worklet;
  let socket;
  const browser = {isSecureContext:secure};
  class Recognition {
    static async available(options) {
      assert.equal(options.processLocally,true);
      return "available";
    }
    start(track) { this.track = track; this.starts = (this.starts || 0) + 1; engine = this; this.onstart(); }
    abort() { this.aborted = true; }
  }
  Recognition.prototype.processLocally = false;
  browser.SpeechRecognition = remote ? undefined : Recognition;
  browser.confirm = () => true;
  browser.AudioContext = class {
    constructor() {
      this.sampleRate = 16000;
      this.audioWorklet = {addModule: async url => assert.equal(url,"/assets/audio-worklet.js")};
    }
    async resume() {}
    async close() {}
    createMediaStreamSource() { return {connect:node=>node}; }
  };
  browser.AudioWorkletNode = class {
    constructor() { this.port = {}; worklet = this; }
    connect() {}
  };
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = Socket.OPEN; this.sent = []; socket = this; }
    send(message) { this.sent.push(message); }
    close() { this.closed = true; }
  }
  browser.location = {href:"http://localhost:18010/#interviews/first"};
  const media = {
    async getUserMedia(options) { calls.push(["microphone",options]); return micStream; },
    async getDisplayMedia(options) { calls.push(["tab",options]); return tabStream; },
  };
  const controller = vm.runInNewContext(script + "\ninterviewAudio", {
    window:browser, AbortController, MediaStream:class {}, URL, WebSocket:Socket, setTimeout, clearTimeout,
    fetch:async (url,options) => { calls.push(["fetch",url,options]); return {ok:true,json:async()=>({text:"服务端结果"})}; },
    navigator:{mediaDevices:media}, document:{querySelector:()=>panel},
  });
  controller.selectInterview("first","中文");
  return {controller,elements,calls,audio,video,media,micStream,tabStream,engine:()=>engine,browser,worklet:()=>worklet,socket:()=>socket};
}

async function main() {
  const mic = setup();
  assert.equal(mic.calls.length,0);
  assert.equal(mic.elements.get("[data-audio-auto]").checked,false);
  await mic.controller.start();
  assert.equal(mic.calls[0][0],"microphone");
  assert.equal(mic.calls[0][1].audio.channelCount.ideal,1);
  assert.equal(mic.calls[0][1].audio.noiseSuppression,true);
  assert.equal(mic.engine().track,mic.audio);
  assert.equal(mic.engine().processLocally,true);
  mic.engine().onresult({resultIndex:0,results:[[{transcript:"正在识别"}]]});
  assert.equal(mic.controller.text(),"正在识别");
  mic.engine().onresult({resultIndex:0,results:[Object.assign([{transcript:"面试问题"}],{isFinal:true})]});
  assert.equal(mic.controller.text().trim(),"面试问题");
  mic.engine().onresult({resultIndex:0,results:[Object.assign([{transcript:"lang chain 和 lang graph"}],{isFinal:true})]});
  assert.equal(mic.controller.text().trim(),"LangChain 和 LangGraph");
  mic.engine().onend();
  await new Promise(resolve => setTimeout(resolve,300));
  assert.equal(mic.engine().starts,2);
  mic.controller.selectInterview("second","English");
  assert.equal(mic.audio.stopped,true);
  assert.equal(mic.engine().aborted,true);
  assert.equal(mic.controller.text(),"");

  const tab = setup();
  tab.controller.controls("source","tab");
  await tab.controller.start();
  assert.equal(tab.calls[0][1].video.displaySurface,"browser");
  assert.equal(tab.calls[0][1].audio,true);
  assert.equal(tab.engine().track,tab.audio);
  tab.controller.stop();
  assert.equal(tab.video.stopped,true);

  const pending = setup();
  let resolve;
  pending.media.getUserMedia = () => new Promise(done => { resolve = done; });
  const capture = pending.controller.start();
  pending.controller.selectInterview(null);
  resolve(pending.micStream);
  await capture;
  assert.equal(pending.audio.stopped,true);
  assert.equal(pending.engine(),undefined);

  const noAudio = setup();
  noAudio.controller.controls("source","tab");
  noAudio.tabStream.getAudioTracks = () => [];
  await noAudio.controller.start();
  assert.equal(noAudio.engine(),undefined);
  assert.match(noAudio.elements.get("[data-audio-status]").textContent,/未共享音频/);

  const insecure = setup(false);
  await insecure.controller.start();
  assert.equal(insecure.calls.length,0);
  assert.equal(insecure.elements.get('[data-action="audio-start"]').disabled,true);

  const remote = setup(true,true);
  remote.controller.setDestination({token:"route-consent",hosts:["example.test"]});
  assert.equal(remote.elements.get("[data-audio-auto]").checked,true);
  assert.match(remote.elements.get("[data-audio-disclosure]").textContent,/example\.test.*发送给当前回答模型/);
  assert.equal(remote.calls.length,0);
  remote.browser.confirm = () => { throw new Error("Unexpected confirmation dialog"); };
  await remote.controller.start();
  assert.equal(remote.calls[0][0],"microphone");
  await remote.worklet().port.onmessage({data:new Int16Array([1,2,3]).buffer});
  const [kind,url,options] = remote.calls[1];
  assert.equal(kind,"fetch");
  assert.equal(url,"/api/interviews/first/transcribe?language=zh");
  assert.equal(options.headers["X-ASR-Consent"],"route-consent");
  assert.equal(Buffer.from(options.body).subarray(0,4).toString(),"RIFF");
  assert.equal(remote.controller.text().trim(),"服务端结果");
  assert.equal(remote.controller.takeQuestion(),"服务端结果");
  remote.controller.setAutomatic(false);
  await remote.worklet().port.onmessage({data:new Int16Array([1,2,3]).buffer});
  assert.equal(remote.controller.takeQuestion(),"");
  remote.controller.stop();
  assert.equal(options.signal.aborted,true);

  const live = setup(true,true);
  live.controller.setDestination({token:"live-consent",hosts:["dashscope.aliyuncs.com"],protocol:"dashscope"});
  await live.controller.start();
  assert.equal(String(live.socket().url),"ws://localhost:18010/api/interviews/first/transcribe/live");
  live.socket().onopen();
  assert.deepEqual(JSON.parse(live.socket().sent[0]),{language:"zh",consent:"live-consent"});
  live.socket().onmessage({data:JSON.stringify({type:"ready",rate:16000})});
  const pcm = new Int16Array([1,2,3]).buffer;
  live.worklet().port.onmessage({data:pcm});
  assert.equal(live.socket().sent[1],pcm);
  live.socket().onmessage({data:JSON.stringify({type:"text",text:"边说边显示",final:false})});
  assert.equal(live.controller.text(),"边说边显示");
  assert.equal(live.controller.questionText(),"");
  let notifications = 0;
  live.controller.onQuestion(() => ++notifications);
  const hear = (text,final) => live.socket().onmessage({data:JSON.stringify({type:"text",text,final})});
  hear("你是谁？",false);
  assert.equal(notifications,0);
  hear("你是谁？",true);
  assert.equal(live.controller.takeQuestion(),"你是谁？");
  live.controller.markSubmitted("你是谁？");
  hear("你是谁?",true);
  assert.equal(live.controller.takeQuestion(),"");
  hear("所以就是爱情。",true);
  assert.equal(live.controller.takeQuestion(),"所以就是爱情。");
  hear("自我介绍一下吧。",true);
  assert.equal(live.controller.questionText(),"自我介绍一下吧。");
  assert.equal(live.controller.takeQuestion(),"自我介绍一下吧。");
  hear("为什么选 Redis？",true);
  hear("继续。",true);
  assert.equal(live.controller.takeQuestion(),"继续。");
  hear("说一下问题",false);
  assert.equal(live.controller.takeQuestion(),"");
  await new Promise(resolve => setTimeout(resolve,1450));
  assert.equal(live.controller.takeQuestion(),"说一下问题");
  hear("说一下问题。",true);
  assert.equal(live.controller.takeQuestion(),"");
  live.controller.finish();
  assert.equal(live.socket().sent[2],"finish");
  assert.equal(live.audio.stopped,true);
  live.socket().onmessage({data:JSON.stringify({type:"text",text:"最后一句",final:true})});
  assert.equal(live.controller.takeQuestion(),"");
  live.socket().onclose();
  assert.equal(live.controller.text().trim(),"最后一句");
  console.log("Audio: local recognition, remote WAV, and live PCM with interim/final results passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
