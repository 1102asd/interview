"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const script = fs.readFileSync(require("node:path").join(__dirname, "../web/audio.js"), "utf8");

function setup(secure = true) {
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
  class Recognition {
    static async available(options) {
      assert.equal(options.processLocally,true);
      return "available";
    }
    start(track) { this.track = track; engine = this; this.onstart(); }
    abort() { this.aborted = true; }
  }
  Recognition.prototype.processLocally = false;
  const media = {
    async getUserMedia(options) { calls.push(["microphone",options]); return micStream; },
    async getDisplayMedia(options) { calls.push(["tab",options]); return tabStream; },
  };
  const controller = vm.runInNewContext(script + "\ninterviewAudio", {
    window:{isSecureContext:secure,SpeechRecognition:Recognition},
    navigator:{mediaDevices:media}, document:{querySelector:()=>panel},
  });
  controller.selectInterview("first","中文");
  return {controller,elements,calls,audio,video,media,micStream,tabStream,engine:()=>engine};
}

async function main() {
  const mic = setup();
  assert.equal(mic.calls.length,0);
  await mic.controller.start();
  assert.equal(mic.calls[0][0],"microphone");
  assert.equal(mic.engine().track,mic.audio);
  assert.equal(mic.engine().processLocally,true);
  mic.engine().onresult({resultIndex:0,results:[[{transcript:"正在识别"}]]});
  assert.equal(mic.controller.text(),"正在识别");
  mic.engine().onresult({resultIndex:0,results:[Object.assign([{transcript:"面试问题"}],{isFinal:true})]});
  assert.equal(mic.controller.text().trim(),"面试问题");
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
  console.log("Audio: explicit start, local interim results, selected tab track, release, and secure-context guard passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
