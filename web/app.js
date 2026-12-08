"use strict";

const app = document.querySelector("#app");
const editor = document.querySelector("#editor");
const notice = document.querySelector("#notice");
const styles = ["简洁", "详细", "技术", "项目经历", "STAR"];
const languages = ["中文", "English"];
const pages = [["home", "工作台", "grid"], ["resumes", "简历管理", "file"], ["jobs", "岗位分析", "bag"],
  ["bank", "面试题库", "book"], ["interviews", "面试记录", "message"], ["models", "模型中心", "cpu"], ["profile", "个人设置", "user"]];
const labels = {active:"进行中", paused:"已暂停", ended:"已结束"};
const intentLabels = {knowledge:"知识题", project:"项目题", coding:"编码题", general:"通用题"};
const intentOptions = [["auto","自动判断"],["knowledge","知识题"],["project","项目题"],["coding","编码题"],["general","通用题"]];
const state = {data:null, auth:"register", page:"home", item:null, selectedTurn:null, tab:"providers", busy:false,
  bank:null, bankQuery:"", bankCategory:"", bankTab:"questions", experiences:null,
  experienceQuery:"", experienceCategory:""};
let catalogRequest = 0;
let screenStream = null;
let screenOwner = null;
let screenRequest = null;
const analysisRuns = new Map();
const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[ch]));
const icon = name => `<svg class="icon" aria-hidden="true"><use href="/assets/icons.svg#${name}"></use></svg>`;
const button = (text, action, className="", symbol="") => `<button type="button" class="btn ${className}" data-action="${action}">${symbol ? icon(symbol) : ""}${esc(text)}</button>`;
const find = (kind,id) => state.data[kind].find(item => item.id === id);
const date = value => value ? new Intl.DateTimeFormat("zh-CN",{dateStyle:"medium",timeStyle:"short"}).format(new Date(value)) : "";
const field = (label, name, value="", config={}) => `<label class="field"><span>${label}</span>${config.area ?
  `<textarea name="${name}" rows="${config.area}" ${config.required ? "required" : ""} maxlength="${config.max || 30000}" placeholder="${esc(config.placeholder)}">${esc(value)}</textarea>` :
  `<input name="${name}" type="${config.type || "text"}" value="${esc(value)}" ${config.required ? "required" : ""} ${config.extra || ""} maxlength="${config.max || 160}" placeholder="${esc(config.placeholder)}">`}</label>`;
const options = (items, selected) => items.map(([value,label]) => `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(label)}</option>`).join("");
const select = (label, name, items, selected, empty) => `<label class="field"><span>${label}</span><select name="${name}">${options(empty !== undefined ? [["",empty], ...items] : items, selected)}</select></label>`;
const picks = (kind, label="name") => state.data[kind].map(item => [item.id, item[label]]);
const modelPicks = (type="chat") => state.data.models.filter(item => (item.type || "chat") === type)
  .map(item => [item.id,item.label]);
const pairs = values => values.map(value => [value, value]);
const check = (label, name, checked) => `<label class="check"><input type="checkbox" name="${name}" ${checked ? "checked" : ""}>${label}</label>`;
const formBody = form => Object.fromEntries(new FormData(form));
const empty = (symbol, title, text, action="") => `<div class="empty">${icon(symbol)}<strong>${title}</strong><p>${text}</p>${action}</div>`;
const heading = (title, subtitle, action="") => `<header class="page-heading"><div><h1>${title}</h1><p>${subtitle}</p></div>${action}</header>`;
const status = item => `<span class="status ${item.status}">${labels[item.status]}</span>`;
const box = (title, body, right="") => `<section class="section"><div class="section-head"><h2>${title}</h2>${right}</div>${body}</section>`;

const answerMarkdown = window.markdownit({html:false, linkify:false, breaks:true}).disable("image");
answerMarkdown.validateLink = url => /^https?:\/\//i.test(url);
answerMarkdown.renderer.rules.table_open = () => '<div class="answer-table" tabindex="0"><table>';
answerMarkdown.renderer.rules.table_close = () => "</table></div>";
const answerMarkup = value => answerMarkdown.render(String(value ?? ""));

function sourceBlock(turn) {
  const sources = (turn?.web_sources || []).slice(0,6);
  if (!sources.length) {
    const status = {unconfigured:"未配置全网搜索", failed:"搜索暂不可用，已使用模型知识",
      complete:"已联网检索，未返回来源链接"}[turn?.search_status];
    return status ? `<p class="answer-sources">${status}</p>` : "";
  }
  return `<div class="answer-sources"><strong>检索来源</strong><ul>${sources.map(source =>
    `<li><a href="${esc(source.url)}" target="_blank" rel="noopener">${esc(source.title)}</a></li>`).join("")}</ul></div>`;
}

function flash(message, error=false) {
  notice.textContent = message;
  notice.className = error ? "shown error" : "shown";
  clearTimeout(flash.timer);
  flash.timer = setTimeout(() => notice.className = "", 4800);
}

async function api(path, method="GET", data) {
  const raw = data instanceof File;
  const response = await fetch(`/api${path}`, {method, headers: data === undefined ? {} : raw ?
    {"Content-Type":"application/octet-stream","X-Filename":encodeURIComponent(data.name)} : {"Content-Type":"application/json"},
    body: data === undefined ? undefined : raw ? data : JSON.stringify(data)});
  const type = response.headers.get("Content-Type") || "";
  if (response.status === 204) return null;
  if (response.ok && type.includes("ndjson")) return response;
  const body = type.includes("application/json") ? await response.json() : null;
  if (!response.ok) {
    if (response.status === 401 && state.data) { state.data = null; analysisRuns.clear(); render(); }
    const detail = body?.detail;
    throw new Error(typeof detail === "string" ? detail : response.status === 413 ? "提交内容超过大小限制" :
      Array.isArray(detail) ? `请检查输入字段：${detail.map(e => e.loc.at(-1)).join("、")}` : `请求失败（${response.status}）`);
  }
  return body;
}

async function refresh() { state.data = await api("/workspace"); }
function go(page, id="") {
  if (state.busy) return;
  location.hash = id ? `${page}/${id}` : page;
}
async function navigate() {
  if (!state.data || state.busy) return;
  const [name, id] = location.hash.slice(1).split("/");
  const requested = location.hash;
  state.page = pages.some(([key]) => key === name) ? name : "home";
  state.item = null;
  state.selectedTurn = null;
  if (state.page === "interviews" && id) {
    try {
      const item = await api(`/interviews/${encodeURIComponent(id)}`);
      if (requested !== location.hash) return;
      state.item = item;
    } catch (error) { flash(error.message, true); }
  }
  if (state.page === "bank") {
    try {
      if (state.bankTab === "experiences") {
        state.experiences = await api(`/experiences?q=${encodeURIComponent(state.experienceQuery)}&category=${encodeURIComponent(state.experienceCategory)}`);
      } else {
        state.bank = await api(`/knowledge?q=${encodeURIComponent(state.bankQuery)}&category=${encodeURIComponent(state.bankCategory)}`);
      }
      if (requested !== location.hash) return;
    } catch (error) { flash(error.message, true); }
  }
  render();
}

function auth() {
  const registering = state.auth === "register";
  return `<main class="auth"><div class="auth-brand"><span class="brand-mark">${icon("spark")}</span><span>AI 面试助手</span></div>
    <section class="auth-form"><p class="eyebrow">INTERVIEW WORKSPACE</p><h1>${registering ? "创建账号" : "登录工作台"}</h1>
    <form data-form="auth">${field("邮箱", "email", "", {type:"email",required:true,max:254,extra:'autocomplete="email"'})}
    ${field("密码", "password", "", {type:"password",required:true,max:128,extra:`minlength="8" autocomplete="${registering ? "new-password" : "current-password"}"`})}
    <button class="btn primary">${registering ? "创建账号" : "登录"}${icon("arrow")}</button></form>
    ${button(registering ? "已有账号？登录" : "还没有账号？注册", "toggle-auth", "quiet")}</section></main>`;
}

function layout(content) {
  const profile = state.data.profile;
  return `<div class="shell"><aside class="sidebar"><a class="brand" href="#home"><span class="brand-mark">${icon("spark")}</span><span>AI 面试助手<small>INTERVIEW WORKSPACE</small></span></a>
    <nav aria-label="主导航">${pages.map(([key,label,symbol]) => `<a class="nav-item ${state.page === key ? "selected" : ""}" href="#${key}" ${state.page === key ? 'aria-current="page"' : ""}>${icon(symbol)}${label}</a>`).join("")}</nav>
    <div class="account"><span class="avatar">${esc(Array.from(profile.name)[0]?.toUpperCase())}</span><span class="account-name">${esc(profile.name)}<small>个人工作区</small></span>
       <button class="btn icon-btn" type="button" data-action="logout" title="退出登录" aria-label="退出登录">${icon("logout")}</button></div>
    </aside><main class="main">${content}</main></div>`;
}

function interviewRows(items) {
  return items.length ? `<div class="records">${items.map(item => `<button class="record" data-action="open:${item.id}">
    <span class="record-icon">${icon("message")}</span><span><strong>${esc(item.name)}</strong><small>${esc(find("jobs",item.job)?.name || "通用面试")} · ${date(item.created)}</small></span>${status(item)}
    <span class="record-count">${item.turns} 轮</span>${icon("arrow")}</button>`).join("")}</div>` :
    empty("message", "暂无面试记录", "创建面试后可在这里回看问答。", button("新建面试","new:interviews","quiet","plus"));
}

function home() {
  const {resumes,jobs,interviews,routes,profile} = state.data;
  const ongoing = interviews.find(item => item.status !== "ended");
  const job = ongoing ? find("jobs",ongoing.job) : jobs[0];
  const resume = ongoing ? find("resumes",ongoing.resume) : find("resumes",job?.resume || profile.default_resume);
  const route = routes.interview_answer;
  const modelIds = ongoing?.override ? [ongoing.override] : [route?.primary,route?.fallback];
  const model = modelIds.map(id => find("models",id)).find(item => item?.enabled && find("providers",item.provider)?.enabled);
  const start = job ? `new:interviews:${job.id}` : "new:interviews";
  const modelTab = !state.data.providers.length ? "providers" : !state.data.models.length ? "models" : "routes";
  const preparation = [
    ["file","简历管理",resume?.name || (resumes.length ? `${resumes.length} 份简历` : "未添加"),"resumes",Boolean(resumes.length)],
    ["bag","岗位分析",job?.name || (jobs.length ? `${jobs.length} 个岗位` : "未添加"),"jobs",Boolean(job?.analysis)],
    ["book","面试题库",`${state.data.knowledge.total} 道参考题`,"bank",Boolean(state.data.knowledge.total)],
    ["user","回答偏好",`${ongoing?.language || profile.language} · ${ongoing?.style || profile.style}`,"profile",true],
  ];

  return heading("工作台", "面试准备与练习") +
    `<section class="session-band" aria-labelledby="session-heading">
      <div class="session-band-main"><span class="record-icon">${icon("message")}</span>
        <div><h2 id="session-heading">${ongoing ? "继续面试" : "下一场面试"}</h2>
        <p class="session-name">${esc(ongoing?.name || job?.name || "手动问答")}</p>
        <p class="session-details">${esc([ongoing && job?.name, job?.company, ongoing ? labels[ongoing.status] : "文本输入", ongoing && `${ongoing.turns} 轮`].filter(Boolean).join(" · "))}</p></div></div>
      <div class="actions">${ongoing ? button("进入面试",`open:${ongoing.id}`,"primary","arrow") : button("新建面试",start,"primary","plus")}
      ${ongoing ? button("新建面试","new:interviews","quiet","plus") : ""}</div>
    </section>
    <div class="model-readiness"><span>${icon("cpu")}<strong>回答模型</strong> ${esc(model?.label || "未配置可用模型")}</span>
    ${button(model ? "模型中心" : "配置模型",`open-models:${modelTab}`,"quiet","arrow")}</div>` +
    box("面试准备", `<div class="prepare">${preparation.map(([symbol,label,detail,key,ready]) =>
      `<a href="#${key}">${icon(symbol)}<span><strong>${label}</strong><small>${esc(detail)}</small></span><span class="status ${ready ? "active" : ""}">${ready ? "已就绪" : "待准备"}</span>${icon("arrow")}</a>`).join("")}</div>`) +
    box("最近面试", interviewRows(interviews.slice(0,5)), `<a class="text-link" href="#interviews">全部面试 ${icon("arrow")}</a>`);
}

const analysisKey = (kind,id) => `analysis-${kind}-${id}`;
const analysisRunning = run => run && run.phase !== "done" && run.phase !== "error";

function analysisPanel(kind,id) {
  return `<section class="analysis-progress" id="${analysisKey(kind,id)}" aria-label="AI 分析进度" hidden>
    <div class="analysis-progress-head"><strong>AI 分析</strong><span role="status"></span></div>
    <progress aria-label="AI 分析进行中"></progress>
    <pre class="analysis-preview" aria-label="模型实时输出" tabindex="0" hidden></pre>
    <div class="analysis-result" hidden></div>
  </section>`;
}

function syncAnalysis(key,run) {
  const panel = document.getElementById(key);
  if (!panel) return;
  const active = analysisRunning(run);
  const result = run.phase === "done";
  const status = {
    waiting:"等待模型响应…", receiving:"正在接收分析结果…", saving:"正在保存结果…",
    done:`分析完成 · ${run.model || "已保存"}`, error:`分析失败，未保存本次结果：${run.error}`,
  };
  panel.hidden = false;
  panel.dataset.phase = run.phase;
  const message = panel.querySelector('[role="status"]');
  if (message.textContent !== status[run.phase]) message.textContent = status[run.phase];
  panel.querySelector("progress").hidden = !active;
  const preview = panel.querySelector(".analysis-preview");
  preview.hidden = result || !run.text;
  if (!preview.hidden) {
    const follow = preview.scrollHeight - preview.scrollTop - preview.clientHeight <= 12;
    if (preview.textContent !== run.text) preview.textContent = run.text;
    if (follow) preview.scrollTop = preview.scrollHeight;
  }
  const output = panel.querySelector(".analysis-result");
  output.hidden = !result;
  if (result) output.innerHTML = displayAnalysis(run.result);
  const control = panel.parentElement.querySelector('[data-action^="analyze:"]');
  control.disabled = active;
  const label = active ? "分析中…" : control.dataset.idleLabel;
  if (control.lastChild.textContent !== label) control.lastChild.textContent = label;
}

function collection(kind) {
  const resume = kind === "resumes";
  const title = resume ? "简历管理" : "岗位分析";
  const symbol = resume ? "file" : "bag";
  return heading(title, resume ? "简历原文与结构化经历" : "岗位要求、简历匹配与准备方向",
    button(resume ? "新增简历" : "新增岗位", `new:${kind}`, "primary", "plus")) +
    (state.data[kind].length ? `<div class="collection">${state.data[kind].map(item => `<article class="resource">
      <div class="resource-top"><span class="record-icon">${icon(symbol)}</span><span><strong>${esc(item.name)}</strong>
      <small>${esc(resume ? date(item.created) : [item.company,find("resumes",item.resume)?.name].filter(Boolean).join(" · "))}</small></span>
      ${state.data.profile.default_resume === item.id ? '<span class="status active">默认</span>' : ""}
      <span class="status ${item.analysis ? "active" : ""}">${item.analysis ? resume ? "已解析" : `匹配 ${item.analysis["匹配分"]} / 100` : "待分析"}</span></div>
      <p class="excerpt">${esc(item.text.slice(0,200))}</p><div class="actions">
      ${button("编辑",`edit:${kind}:${item.id}`)}<button type="button" class="btn quiet" data-action="analyze:${kind}:${item.id}"
      data-idle-label="${item.analysis ? "重新分析" : "AI 分析"}" aria-controls="${analysisKey(kind,item.id)}">${icon("spark")}${item.analysis ? "重新分析" : "AI 分析"}</button>
      ${item.analysis ? button("查看结果",`analysis:${kind}:${item.id}`,"quiet") : ""}
      ${resume ? button("设为默认",`default:${item.id}`,"quiet") : button("创建面试",`new:interviews:${item.id}`,"quiet")}
      ${button("删除",`delete:${kind}:${item.id}`,"quiet danger")}</div>${analysisPanel(kind,item.id)}</article>`).join("")}</div>` :
      empty(symbol, resume ? "暂无简历" : "暂无目标岗位", resume ? "支持 PDF、DOCX、TXT、Markdown 和粘贴文本。" : "添加目标岗位及岗位描述。",
        button(resume ? "新增简历" : "新增岗位",`new:${kind}`,"primary","plus")));
}

function bank() {
  const summary = state.data.knowledge.experiences;
  const data = state.bank || {items:[], total:state.data.knowledge.total, categories:state.data.knowledge.categories};
  const actual = state.experiences || {items:[], ...summary};
  const tabs = `<div class="tabs bank-tabs" aria-label="面试题库">${button("整理参考", "bank-tab:questions",
    state.bankTab === "questions" ? "tab current" : "tab")}${button(`真实面经 ${summary.total}`, "bank-tab:experiences",
    state.bankTab === "experiences" ? "tab current" : "tab")}</div>`;
  const headingBlock = heading("面试题库", `${data.total} 道整理参考题 · ${summary.total} 篇真实面经 / ${summary.questions} 道原题`);
  if (state.bankTab === "experiences") {
    return headingBlock + tabs +
      `<form class="bank-search" data-form="experiences">
        <label class="field"><span>搜索真实原题</span><input name="q" value="${esc(state.experienceQuery)}" maxlength="200" placeholder="如 mamba-state、KV Cache、LRU"></label>
        ${select("分类","category",actual.categories.map(value => [value,value]),state.experienceCategory,"全部分类")}
        <button class="btn primary">${icon("search")}搜索</button>
      </form>` +
      (actual.items.length ? `<div class="bank-list">${actual.items.map(item => `<article class="bank-entry experience-entry">
        <div class="bank-meta"><span class="status active">${esc(item.category)}</span><span class="status">${esc(item.company)}</span><span class="muted">${esc([item.date,item.rounds,item.result].filter(value => value && value !== "—").join(" · "))}</span></div>
        <h3><a href="${esc(item.url)}" target="_blank" rel="noopener">${esc(item.title)}</a></h3>
        <p class="excerpt">${esc([item.company,item.position].filter(Boolean).join(" · "))}</p>
        <details><summary>${item.questions.length} 道匹配问题</summary><ol class="experience-questions">${item.questions.map(question => `<li>
          <div><strong>${esc(question.question)}</strong>${question.tag ? `<span class="tag">${esc(question.tag)}</span>` : ""}</div>
          ${question.round ? `<small>${esc(question.round)}</small>` : ""}
          ${question.answers.length ? `<p>${esc(question.answers.join(" "))}</p>` : ""}
        </li>`).join("")}</ol></details>
        ${item.summary?.length ? `<details><summary>原站总结</summary><ul>${item.summary.map(value => `<li>${esc(value)}</li>`).join("")}</ul></details>` : ""}
        <p class="bank-source">offerseed 面经 · <a class="text-link" href="${esc(item.url)}" target="_blank" rel="noopener">查看原文</a></p>
      </article>`).join("")}</div>` : empty("book", "没有匹配的面经", "换一个技术关键词或切换分类。"));
  }
  return headingBlock + tabs +
    `<form class="bank-search" data-form="bank">
      <label class="field"><span>搜索整理参考题</span><input name="q" value="${esc(state.bankQuery)}" maxlength="200" placeholder="如 RAG、记忆层、缓存穿透"></label>
      ${select("分类","category",data.categories.map(value => [value,value]),state.bankCategory,"全部分类")}
      <button class="btn primary">${icon("search")}搜索</button>
    </form>` +
    (data.items.length ? `<div class="bank-list">${data.items.map(item => `<article class="bank-entry">
      <div class="bank-meta"><span class="status active">${esc(item.category)}</span><span class="status">${esc(item.difficulty)}</span><span class="muted">${esc(item.role)}</span></div>
      <h3>${esc(item.question)}</h3><p class="bank-answer">${esc(item.answer)}</p>
      <div class="tags">${item.tags.map(tag => `<span class="tag">${esc(tag)}</span>`).join("")}</div>
      ${item.followups?.length ? `<details><summary>常见追问</summary><ul>${item.followups.map(value => `<li>${esc(value)}</li>`).join("")}</ul></details>` : ""}
      <p class="bank-source">${esc(item.source.site)} · ${esc(item.source.title)}</p></article>`).join("")}</div>` :
      empty("book", "没有匹配的题目", "换一个技术关键词或切换分类。"));
}

function modelPage() {
  const {providers,scenes,routes} = state.data;
  const tabs = [["providers","供应商"],["models","模型"],["routes","业务路由"],["test","Playground"]];
  let panel;
  if (state.tab === "providers" || state.tab === "models") {
    const kind = state.tab;
    const provider = kind === "providers";
    const label = provider ? "供应商" : "模型";
    panel = box(label, state.data[kind].length ? `<div class="collection">${state.data[kind].map(item => `<article class="resource compact">
      <div class="resource-top"><span class="record-icon">${icon("cpu")}</span><span><strong>${esc(provider ? item.name : item.label)}</strong>
      <small>${esc(provider ? item.url : `${find("providers",item.provider)?.name} · ${item.name} · ${
        item.type === "search" ? `全网搜索 · ${item.search_protocol || "tavily"}` :
        item.asr_protocol === "dashscope" ? "百炼实时" : item.type === "asr" ? "语音转写" : "文本对话"}`)}</small></span>
      <span class="status ${item.enabled ? "active" : ""}">${item.enabled ? "已启用" : "已禁用"}</span></div>
      <div class="actions">${button("编辑",`edit:${kind}:${item.id}`)}${provider || item.type === "asr" || item.type === "search" ? "" : button("测试",`test:${item.id}`,"quiet")}
      ${button("删除",`delete:${kind}:${item.id}`,"quiet danger")}</div></article>`).join("")}</div>` :
      empty("cpu",`暂无${label}`,provider ? "OpenAI Compatible · Chat Completions" : `${providers.length} 个可配置供应商`),
      button(`新增${label}`,`new:${kind}`,"primary","plus"));
  } else if (state.tab === "routes") {
    panel = box("场景路由", `<div class="routes">${Object.entries(scenes).map(([scene,label]) => {
      const choices = modelPicks(scene === "speech_recognition" ? "asr" : scene === "web_search" ? "search" : "chat");
      return `<form class="route" data-form="route" data-id="${scene}"><strong>${label}<small>${scene}</small></strong>
      ${select("主模型","primary",choices,routes[scene]?.primary,"未配置")}
      ${select("备用模型","fallback",choices,routes[scene]?.fallback,"无备用")}
      <button class="btn" ${choices.length ? "" : "disabled"}>保存</button></form>`;
    }).join("")}</div>`);
  } else {
    panel = box("模型测试", modelPicks().length ? `<form class="playground" data-form="test">
      ${select("模型","model",modelPicks(),state.testModel)}
      ${field("测试 Prompt","text","请用一句话介绍你自己。",{area:4,required:true,max:6000})}
      <div><button class="btn primary">${icon("arrow")}发送</button></div>
      <div id="play-result" class="output" aria-live="polite"></div></form>` : empty("cpu","暂无可测试模型","添加文本对话模型后可发起请求。"));
  }
  return heading("模型中心", "供应商配置、模型参数与业务路由") +
    `<div class="tabs" aria-label="模型中心">${tabs.map(([key,label]) => button(label,`tab:${key}`,state.tab === key ? "tab current" : "tab")).join("")}</div>${panel}`;
}

function profile() {
  const p = state.data.profile;
  return heading("个人设置", esc(p.email)) + `<form class="settings" data-form="profile">
    ${field("昵称","name",p.name,{required:true,max:80})}${select("首选语言","language",pairs(languages),p.language)}
    ${select("回答风格","style",pairs(styles),p.style)}${select("默认简历","default_resume",picks("resumes"),p.default_resume,"无")}
    ${field("自定义 Prompt","prompt",p.prompt,{area:4,max:1000})}<div><button class="btn primary">保存设置</button></div></form>`;
}

function live(item) {
  const latest = state.selectedTurn ?? item.messages.length - 1;
  const current = item.messages[latest];
  const active = item.status === "active";
  const ended = item.status === "ended";
  const modelId = item.override || state.data.routes.interview_answer?.primary;
  return heading(esc(item.name), `${esc(find("jobs",item.job)?.name || "通用面试")} · ${date(item.created)}`,
    `<div class="actions">${button("返回记录","list")}${ended ? button("删除记录",`delete:interviews:${item.id}`,"quiet danger") :
      `${button(active ? "暂停" : "恢复",`session:${active ? "paused" : "active"}`)}${button("结束面试","session:ended","primary")}`}</div>`) +
    `<div class="live"><section class="live-pane"><div class="pane-title"><h2>对话记录</h2><span>${item.messages.length} 轮</span></div>
    <div class="timeline">${item.messages.length ? item.messages.map((turn,index) => `<button class="turn ${latest === index ? "current" : ""}" data-action="turn:${index}"><small>第 ${index+1} 轮 · ${date(turn.time * 1000)}</small><strong>${esc(turn.question)}</strong></button>`).join("") :
      '<p class="muted">暂无问题</p>'}</div>
    ${active ? `<section id="interview-audio" class="audio-capture" aria-label="音频转写">
       <div class="pane-title"><h3>音频转写</h3><span data-audio-status role="status"></span></div>
       <div class="audio-options">
         <label class="field"><span>转写方式</span><select data-audio-mode><option value="local">浏览器本机</option><option value="server">服务端 ASR</option></select></label>
         <label class="field"><span>音频来源</span><select data-audio-source><option value="microphone">麦克风</option><option value="tab">会议标签页音频</option></select></label>
         <label class="field"><span>转写语言</span><select data-audio-language><option value="zh-CN">中文</option><option value="en-US">English</option></select></label>
       </div>
       <label class="check audio-auto"><input type="checkbox" data-audio-auto>转写后自动回答</label>
       <p class="muted audio-disclosure" data-audio-disclosure hidden></p>
       <div class="actions">${button("开始转写","audio-start")}${button("停止","audio-stop")}${button("填入问题","audio-use","quiet")}</div>
       <div class="audio-text" data-audio-text aria-label="转写结果"></div>
     </section>
     <section id="interview-screen" class="screen-capture" aria-label="屏幕截图解题">
       <div class="pane-title"><h3>屏幕截图解题</h3><span data-screen-status role="status"></span></div>
       <label class="field"><span>截图问题（可选）</span><textarea data-screen-question rows="2" maxlength="2000" placeholder="留空则直接识别截图中的题目或代码"></textarea></label>
       <div class="actions">${button("共享屏幕","screen-share","","grid")}${button("截图解题","screen-capture","primary","spark")}${button("停止共享","screen-stop","quiet")}</div>
       <p class="muted">截图会发送给当前回答模型，应用不保存原图。</p>
     </section>` : ""}
    ${!ended ? `<form data-form="answer" class="ask">${field("手动输入问题","text","",{area:3,required:true,max:6000,placeholder:"输入面试问题"})}
     <div class="ask-options">${select("题型","intent",intentOptions,"auto")}<button class="btn primary" ${active ? "" : "disabled"}>${icon("arrow")}生成回答</button></div></form>` : ""}</section>
    <section class="live-pane answer-pane"><div class="pane-title"><h2>AI 回答</h2><div class="actions">
    ${current?.answer ? button("复制","copy-answer","quiet") : ""}
    ${active && current && !current.screenshot && latest === item.messages.length-1 ? button("重新生成","retry","quiet") : ""}</div></div>
    <h3 id="question-title">${esc(current?.question || (ended ? "无问答记录" : "等待面试问题"))}</h3>
    ${current?.kind || current?.screenshot ? `<div class="answer-meta">${current.screenshot ? '<span class="status active">截图</span>' : ""}
      <span class="status">${esc(intentLabels[current.kind] || "通用题")}</span>${current.model ? `<span class="muted">${esc(current.model)}</span>` : ""}</div>` : ""}
    <div id="live-result" class="output answer-output" aria-live="polite">${answerMarkup(current?.answer)}</div>
    ${sourceBlock(current)}
    ${ended ? `<div class="pane-title review-title"><h2>面试复盘</h2>${item.messages.length ? button(item.review ? "重新生成" : "生成复盘","review","quiet","spark") : ""}</div>
    <div id="review-result" class="output" aria-live="polite">${esc(item.review)}</div>` : ""}</section>
    <aside class="live-pane"><div class="pane-title"><h2>面试信息</h2>${status(item)}</div><dl class="metadata">
    <dt>简历</dt><dd>${esc(find("resumes",item.resume)?.name || "未关联")}</dd><dt>目标岗位</dt><dd>${esc(find("jobs",item.job)?.name || "未关联")}</dd>
    <dt>回答模型</dt><dd>${esc(find("models",modelId)?.label || "未配置")}</dd><dt>回答语言</dt><dd>${esc(item.language)}</dd>
    <dt>输入来源</dt><dd>${active ? "文本 / 音频转写 / 截图" : current?.screenshot ? "截图" : "文本"}</dd>${ended ? `<dt>回答风格</dt><dd>${esc(item.style)}</dd>` : ""}</dl>
    ${ended ? "" : `<form data-form="style">${select("回答风格","style",pairs(styles),item.style)}<button class="btn">更新</button></form>`}</aside></div>`;
}

function render() {
  const activeInterview = state.data && state.page === "interviews" && state.item?.status === "active" ? state.item : null;
  interviewAudio.setDestination(state.data?.asr || null);
  interviewAudio.selectInterview(activeInterview?.id || null,activeInterview?.language);
  if (!activeInterview || (screenOwner && screenOwner !== activeInterview.id)) stopScreenShare();
  if (!state.data) { app.innerHTML = auth(); return; }
  const content = {home, resumes:()=>collection("resumes"), jobs:()=>collection("jobs"), bank, models:modelPage, profile,
    interviews:()=>state.item ? live(state.item) : heading("面试记录","查看历史问答和面试复盘",button("新建面试","new:interviews","primary","plus")) + interviewRows(state.data.interviews)};
  app.innerHTML = layout(content[state.page]());
  interviewAudio.update();
  updateScreenControls();
  if (state.page === "resumes" || state.page === "jobs") {
    for (const [key,run] of analysisRuns) syncAnalysis(key,run);
  }
}

function showDialog(title, body) {
  editor.innerHTML = `<div class="dialog-head"><h2>${esc(title)}</h2><button type="button" class="btn icon-btn" data-action="close" title="关闭" aria-label="关闭">${icon("close")}</button></div>${body}`;
  if (!editor.open) editor.showModal();
}

function edit(kind, id, jobId) {
  const item = id ? find(kind,id) : {};
  const p = state.data.profile;
  let fields;
  if (kind === "resumes") {
    fields = field("简历名称","name",item.name,{required:true}) +
      '<label class="field"><span>导入文件</span><input id="resume-file" type="file" accept=".pdf,.docx,.txt,.md,.markdown"></label>' +
      field("简历原文","text",item.text,{area:8,required:true}) +
      (item.analysis ? field("结构化结果（JSON）","analysis",JSON.stringify(item.analysis,null,2),{area:8,max:100000}) : "");
  } else if (kind === "jobs") {
    if (!state.data.resumes.length) { flash("请先保存一份简历",true); go("resumes"); return; }
    fields = field("岗位名称","name",item.name,{required:true}) + field("公司","company",item.company) +
      select("使用简历","resume",picks("resumes"),item.resume || p.default_resume) + field("岗位描述","text",item.text,{area:8,required:true});
  } else if (kind === "providers") {
    fields = field("供应商名称","name",item.name,{required:true,max:100}) + field("API Base URL","url",item.url,{type:"url",required:true,max:500,placeholder:"https://api.openai.com/v1"}) +
      field("API Key","key","",{type:"password",required:!id,max:4000,placeholder:id ? "已保存；留空不修改" : "",extra:'autocomplete="new-password"'}) +
      check("启用供应商","enabled",item.enabled ?? true);
  } else if (kind === "models") {
    if (!state.data.providers.length) { state.tab = "providers"; render(); flash("请先添加供应商",true); return; }
    fields = select("供应商","provider",picks("providers"),item.provider) +
      select("模型类型","type",[["chat","文本对话"],["asr","语音转写（ASR）"],["search","全网搜索"]],item.type || "chat") +
      `<div class="model-asr-options" ${item.type === "asr" ? "" : "hidden"}>${select("转写协议","asr_protocol",
        [["http","OpenAI 兼容 · 分段上传"],["dashscope","阿里云百炼 · 实时 WebSocket"]],item.asr_protocol || "http")}</div>` +
      `<div class="model-search-options" ${item.type === "search" ? "" : "hidden"}>${select("搜索协议","search_protocol",
        [["deepseek","DeepSeek 官方搜索"],["tavily","Tavily"],["brave","Brave Search"],["searxng","SearXNG"]],
        item.search_protocol || (id && item.type === "search" ? "tavily" : "deepseek"))}</div>` +
      `<div class="model-catalog" ${item.type === "search" ? "hidden" : ""}>${button(item.asr_protocol === "dashscope" ? "查看百炼实时模型" : "获取供应商模型","fetch-models","","cpu")}
       <div data-catalog-picker></div><p data-catalog-status class="muted" role="status"></p></div>` +
      field(item.type === "search" ? "搜索标识" : "API 模型名称","name",item.name,{required:true,
        placeholder:item.type === "search" ? "如 deepseek-search" : "从供应商列表选择，或手动输入模型 ID"}) +
      field("显示名称","label",item.label,{required:true,max:100}) + check("启用模型","enabled",item.enabled ?? true) +
      `<div class="model-chat-options" ${item.type === "asr" || item.type === "search" ? "hidden" : ""}>` +
      check("供应商支持流式响应","stream",item.stream ?? true) +
      select("Token 参数","token_parameter",pairs(["max_tokens","max_completion_tokens"]),item.token_parameter) +
      field("最大输出 Token","max_tokens",item.max_tokens ?? 1800,{type:"number",required:true,extra:'min="64" max="32000"'}) +
      field("Temperature","temperature",item.temperature,{type:"number",extra:'min="0" max="2" step="0.1"'}) + "</div>" +
      field("超时（秒）","timeout",item.timeout ?? 30,{type:"number",required:true,extra:'min="5"'});
  } else {
    const job = find("jobs",jobId);
    fields = field("面试名称","name",job ? `${job.name}面试` : "",{required:true}) +
      select("岗位","job",picks("jobs"),jobId,"不关联岗位") +
      select("简历","resume",picks("resumes"),job?.resume || p.default_resume,"随岗位或不关联") +
      select("回答语言","language",pairs(languages),p.language) + select("回答风格","style",pairs(styles),p.style) +
      select("回答模型","override",modelPicks(),"","使用场景路由");
  }
  const title = {resumes:"简历",jobs:"岗位",providers:"供应商",models:"模型",interviews:"面试"}[kind];
  showDialog(`${id ? "编辑" : "新增"}${title}`,`<form class="dialog-body" data-form="save" data-kind="${kind}" data-id="${id || ""}">${fields}
    <div class="actions">${button("取消","close")}<button class="btn primary">${kind === "interviews" ? "创建并进入" : "保存"}</button></div></form>`);
}

function displayAnalysis(value) {
  if (Array.isArray(value)) return value.length ? `<ul>${value.map(item => `<li>${displayAnalysis(item)}</li>`).join("")}</ul>` : "未记录";
  if (typeof value === "object" && value !== null) return `<dl class="analysis-list">${Object.entries(value).map(([k,v]) =>
    `<dt>${esc(k)}</dt><dd>${displayAnalysis(v)}</dd>`).join("")}</dl>`;
  return esc(value === "" ? "未记录" : value);
}

const dashscopeCatalog = form => form.elements.type.value === "asr" && form.elements.asr_protocol.value === "dashscope";

async function fetchProviderModels(control) {
  const form = control.form;
  const request = ++catalogRequest;
  const provider = form.elements.provider.value;
  const dashscope = dashscopeCatalog(form);
  const picker = form.querySelector("[data-catalog-picker]");
  const status = form.querySelector("[data-catalog-status]");
  const current = () => request === catalogRequest && editor.open && form.isConnected;
  control.disabled = true;
  picker.replaceChildren();
  status.textContent = "正在读取模型列表…";
  try {
    const {models} = await api(`/providers/${encodeURIComponent(provider)}/models${dashscope ? "?catalog=dashscope" : ""}`);
    if (!current()) return;
    if (!models.length) {
      status.textContent = "供应商未返回可选模型，可手动输入模型 ID。";
      return;
    }
    picker.innerHTML = select(dashscope ? "百炼实时模型" : "供应商模型","catalog_model",pairs(models),
      form.elements.name.value,"请选择模型");
    status.textContent = dashscope ? "百炼实时预设，实际可用性取决于账号权限与地域。" :
      `供应商通用目录返回 ${models.length} 个模型，未验证模型能力。`;
  } catch (error) {
    if (current()) status.textContent = `${error.message}。也可手动输入模型 ID。`;
  } finally {
    if (current()) control.disabled = false;
  }
}

async function* readEvents(response) {
  if (!response?.body) throw new Error("未收到模型响应");
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const event = JSON.parse(buffer.slice(0,index));
      buffer = buffer.slice(index+1);
      if (event.error) throw new Error(event.error);
      yield event;
    }
  }
}

async function consume(response, target) {
  let text = "", result;
  const markdown = target.classList.contains("answer-output");
  let renderedAt = -Infinity;
  const show = value => {
    if (markdown) target.innerHTML = answerMarkup(value);
    else target.textContent = value;
  };
  for await (const event of readEvents(response)) {
    if (event.delta) {
      text += event.delta;
      if (!markdown || performance.now() - renderedAt >= 80) {
        show(text);
        renderedAt = performance.now();
      }
    }
    if (event.result !== undefined) result = event;
  }
  if (!result) throw new Error("输出中断，结果未确认");
  show(result.result);
  return result;
}

async function runAnalysis(kind,id) {
  const key = analysisKey(kind,id);
  if (analysisRunning(analysisRuns.get(key))) return;
  const run = {phase:"waiting",text:""};
  analysisRuns.set(key,run);
  syncAnalysis(key,run);
  try {
    const response = await api(`/${kind}/${id}/analyze?stream=true`,"POST");
    let completed;
    for await (const event of readEvents(response)) {
      if (analysisRuns.get(key) !== run) return;
      if (event.delta) {
        run.phase = "receiving";
        run.text += event.delta;
      } else if (event.phase === "saving") run.phase = "saving";
      else if (event.result !== undefined) completed = event;
      syncAnalysis(key,run);
    }
    if (!completed) throw new Error("输出中断，结果未确认");
    const item = state.data && find(kind,id);
    if (!item || analysisRuns.get(key) !== run) return;
    item.analysis = completed.result;
    Object.assign(run,{phase:"done",result:completed.result,model:completed.model,text:""});
    if (state.page === kind) render();
  } catch (error) {
    if (analysisRuns.get(key) !== run) return;
    Object.assign(run,{phase:"error",error:error.message});
    syncAnalysis(key,run);
  }
}

async function runAI(action, data, target, refreshItem=true, preserveDraft=false, questionOverride="") {
  const oldOutput = target.innerHTML;
  const title = document.querySelector("#question-title");
  const oldTitle = title?.textContent;
  target.textContent = "正在等待模型响应…";
  if (title && (action.endsWith("/answer") || questionOverride)) title.textContent = questionOverride || data.text;
  state.busy = true;
  const controls = [...app.querySelectorAll('button:not(:disabled):not([data-action^="audio-"])')];
  controls.forEach(control => control.disabled = true);
  try {
    const result = await consume(await api(action,"POST",data),target);
    if (refreshItem) {
      state.item = await api(`/interviews/${state.item.id}`);
      state.selectedTurn = null;
      await refresh();
      const input = '[data-form="answer"] textarea';
      const draft = preserveDraft ? document.querySelector(input)?.value : "";
      render();
      const nextInput = draft && document.querySelector(input);
      if (nextInput) nextInput.value = draft;
    } else {
      const usage = result.usage;
      target.textContent += `\n\n${result.model} · 首段 ${result.first_ms ?? "—"} ms · 总耗时 ${result.elapsed_ms} ms` +
        (usage ? ` · 输入 ${usage.prompt_tokens ?? "—"} / 输出 ${usage.completion_tokens ?? "—"} Token` : "");
    }
    if (result.fallback) flash(`已切换备用模型：${result.model}`);
  } catch (error) {
    if (refreshItem) target.innerHTML = oldOutput;
    else target.textContent = "";
    if (title) title.textContent = oldTitle;
    throw error;
  } finally {
    state.busy = false;
    controls.forEach(control => control.disabled = false);
    updateScreenControls();
    const desired = `${state.page}${state.item ? `/${state.item.id}` : ""}`;
    if (location.hash && location.hash.slice(1) !== desired && state.data) navigate();
    else if (action.endsWith("/answer") || action.endsWith("/screenshot")) answerAudioQuestion();
  }
}

function updateScreenControls() {
  const panel = document.querySelector("#interview-screen");
  if (!panel) return;
  const supported = window.isSecureContext && Boolean(navigator.mediaDevices?.getDisplayMedia);
  const active = Boolean(screenStream && screenOwner === state.item?.id);
  panel.querySelector('[data-action="screen-share"]').disabled = !supported || active || state.busy || Boolean(screenRequest);
  panel.querySelector('[data-action="screen-capture"]').disabled = !active || state.busy || Boolean(screenRequest);
  panel.querySelector('[data-action="screen-stop"]').disabled = !active;
  panel.querySelector("[data-screen-status]").textContent = !supported ? "此环境不支持屏幕共享" :
    active ? "屏幕已共享" : screenRequest ? "等待共享授权…" : "未共享屏幕";
}

function stopScreenShare() {
  screenRequest = null;
  if (screenStream) screenStream.getTracks().forEach(track => track.stop());
  screenStream = null;
  screenOwner = null;
  updateScreenControls();
}

async function shareScreen() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
    throw new Error("屏幕截图需要 HTTPS 或 localhost");
  }
  const item = state.item;
  const request = screenRequest = {};
  updateScreenControls();
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video:{frameRate:{ideal:8}}, audio:false, selfBrowserSurface:"exclude",
    });
  } finally {
    if (screenRequest === request) {
      screenRequest = null;
      updateScreenControls();
    } else if (stream) {
      stream.getTracks().forEach(track => track.stop());
      stream = null;
    }
  }
  if (!stream) return;
  if (state.item?.id !== item.id || state.item?.status !== "active" || location.hash !== `#interviews/${item.id}`) {
    stream.getTracks().forEach(track => track.stop());
    return;
  }
  const track = stream.getVideoTracks()[0];
  if (!track) { stream.getTracks().forEach(item => item.stop()); throw new Error("未获得屏幕画面"); }
  stopScreenShare();
  screenStream = stream;
  screenOwner = item.id;
  track.addEventListener("ended", () => {
    if (screenStream === stream) stopScreenShare();
  }, {once:true});
  updateScreenControls();
}

async function captureScreen() {
  const track = screenStream?.getVideoTracks()[0];
  if (!track || track.readyState === "ended") throw new Error("请先共享屏幕");
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = screenStream;
  try {
    let timer;
    try {
      await Promise.race([video.play(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("等待屏幕画面超时")), 4000);
      })]);
    } finally {
      clearTimeout(timer);
    }
    const settings = track.getSettings();
    const sourceWidth = video.videoWidth || settings.width || 1280;
    const sourceHeight = video.videoHeight || settings.height || 720;
    const scale = Math.min(1,1920 / Math.max(sourceWidth,sourceHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1,Math.round(sourceWidth * scale));
    canvas.height = Math.max(1,Math.round(sourceHeight * scale));
    canvas.getContext("2d").drawImage(video,0,0,canvas.width,canvas.height);
    return canvas.toDataURL("image/jpeg",.82);
  } finally {
    video.pause();
    video.srcObject = null;
  }
}

async function screenshotAnswer() {
  const item = state.item;
  if (!item || item.status !== "active" || state.busy || screenRequest) return;
  const target = document.querySelector("#live-result");
  const question = document.querySelector("[data-screen-question]")?.value.trim() || "";
  if (!target) return;
  const request = screenRequest = {};
  updateScreenControls();
  try {
    const image = await captureScreen();
    if (screenRequest !== request || !target.isConnected || state.busy ||
        location.hash !== `#interviews/${item.id}`) return;
    document.querySelector("[data-screen-status]").textContent = "正在识别并解答截图…";
    await runAI(`/interviews/${item.id}/screenshot`,{image,text:question},target,true,true,question || "截图解题");
  } finally {
    if (screenRequest === request) screenRequest = null;
    updateScreenControls();
    answerAudioQuestion();
  }
}

async function answerAudioQuestion() {
  const item = state.item;
  if (!state.data || state.busy || screenRequest || item?.status !== "active" || location.hash !== `#interviews/${item.id}`) return;
  if (document.querySelector('[data-form="answer"] textarea')?.value.trim()) return;
  const target = document.querySelector("#live-result");
  if (!target) return;
  const text = interviewAudio.takeQuestion();
  if (!text) return;
  interviewAudio.markSubmitted(text);
  try {
    await runAI(`/interviews/${item.id}/answer`,{text},target,true,true);
  } catch (error) { flash(error.message,true); }
}

interviewAudio.onQuestion(answerAudioQuestion);

document.addEventListener("click", async event => {
  const control = event.target.closest("[data-action]");
  if (!control || control.disabled) return;
  const [action,kind,id] = control.dataset.action.split(":");
  if (action === "audio-stop") { interviewAudio.finish(); return; }
  if (action === "audio-start") { await interviewAudio.start(); return; }
  if (action === "screen-stop") { stopScreenShare(); return; }
  if (action === "audio-use") {
    const input = document.querySelector('[data-form="answer"] textarea');
    if (input) { input.value = interviewAudio.questionText(); input.focus(); }
    return;
  }
  if (state.busy) return;
  try {
    if (action === "toggle-auth") { state.auth = state.auth === "login" ? "register" : "login"; render(); }
    else if (action === "close") editor.close();
    else if (action === "logout") { await api("/logout","POST"); state.data = null; analysisRuns.clear(); state.auth = "login"; render(); }
    else if (action === "screen-share") await shareScreen();
    else if (action === "screen-capture") await screenshotAnswer();
    else if (action === "copy-answer") {
      const latest = state.selectedTurn ?? state.item.messages.length - 1;
      await navigator.clipboard.writeText(state.item.messages[latest]?.answer || "");
      flash("回答已复制");
    }
    else if (action === "tab") { state.tab = kind; render(); }
    else if (action === "bank-tab") { state.bankTab = kind; await navigate(); }
    else if (action === "open-models") { state.tab = kind; go("models"); }
    else if (action === "test") { state.tab = "test"; state.testModel = kind; render(); }
    else if (action === "open") go("interviews",kind);
    else if (action === "list") go("interviews");
    else if (action === "new") edit(kind,null,id);
    else if (action === "edit") edit(kind,id);
    else if (action === "fetch-models") await fetchProviderModels(control);
    else if (action === "analysis") showDialog("分析结果",`<section class="dialog-body">${displayAnalysis(find(kind,id).analysis)}</section>`);
    else if (action === "analyze") await runAnalysis(kind,id);
    else if (action === "default") {
      await api("/profile","PUT",{...state.data.profile,default_resume:kind}); await refresh(); render(); flash("已设为默认简历");
    } else if (action === "delete" && window.confirm("确定删除这条记录？")) {
      await api(`/${kind}/${id}`,"DELETE"); await refresh();
      analysisRuns.delete(analysisKey(kind,id));
      if (state.item?.id === id) go("interviews"); else render();
      flash("已删除");
    } else if (action === "turn") { state.selectedTurn = Number(kind); render(); }
    else if (action === "session") {
      if (kind === "ended" && !window.confirm("确定结束本场面试？")) return;
      if (kind !== "active") interviewAudio.stop();
      if (kind !== "active") stopScreenShare();
      state.item = await api(`/interviews/${state.item.id}`,"PATCH",{status:kind}); await refresh(); render();
    } else if (action === "review") {
      await runAI(`/interviews/${state.item.id}/review`,undefined,document.querySelector("#review-result"));
    } else if (action === "retry") {
      const last = state.item.messages.at(-1);
      await runAI(`/interviews/${state.item.id}/answer`,{text:last.question,retry:true},document.querySelector("#live-result"));
    }
  } catch (error) { flash(error.message,true); }
});

document.addEventListener("submit", async event => {
  const form = event.target;
  if (!form.dataset.form) return;
  event.preventDefault();
  if (state.busy || form.dataset.pending) return;
  form.dataset.pending = "1";
  const data = formBody(form), {id,kind} = form.dataset;
  try {
    switch (form.dataset.form) {
      case "auth":
        await api(`/${state.auth}`,"POST",data); await refresh(); await navigate(); break;
      case "save": {
        delete data.catalog_model;
        if (kind === "resumes" && data.analysis) {
          try { data.analysis = JSON.parse(data.analysis); } catch { throw new Error("结构化结果不是有效 JSON"); }
        } else if (kind === "resumes") data.analysis = null;
        if (kind === "models" || kind === "providers") data.enabled = Boolean(data.enabled);
        if (kind === "models") {
          data.stream = Boolean(data.stream);
          data.temperature = data.temperature === "" ? null : Number(data.temperature);
          if (data.type !== "asr") data.asr_protocol = "http";
          if (data.type !== "search") delete data.search_protocol;
        }
        const item = await api(`/${kind}${id ? `/${id}` : ""}`,id ? "PUT" : "POST",data);
        const key = analysisKey(kind,id);
        if (id && !analysisRunning(analysisRuns.get(key))) analysisRuns.delete(key);
        editor.close(); await refresh();
        if (kind === "interviews") go("interviews",item.id); else render();
        flash("已保存");
        break;
      }
      case "profile": await api("/profile","PUT",data); await refresh(); render(); flash("设置已保存"); break;
      case "route":
        await api(`/routes/${id}`,data.primary ? "PUT" : "DELETE",data.primary ? data : undefined);
        await refresh(); render(); flash("路由已保存"); break;
      case "style": state.item = await api(`/interviews/${state.item.id}`,"PATCH",data); render(); flash("风格已更新"); break;
      case "answer":
        interviewAudio.markSubmitted(data.text);
        await runAI(`/interviews/${state.item.id}/answer`,data,document.querySelector("#live-result")); break;
      case "test": await runAI(`/models/${data.model}/test`,{text:data.text},document.querySelector("#play-result"),false); break;
      case "bank":
        state.bankQuery = data.q.trim();
        state.bankCategory = data.category;
        state.bank = await api(`/knowledge?q=${encodeURIComponent(state.bankQuery)}&category=${encodeURIComponent(state.bankCategory)}`);
        render();
        break;
      case "experiences":
        state.experienceQuery = data.q.trim();
        state.experienceCategory = data.category;
        state.experiences = await api(`/experiences?q=${encodeURIComponent(state.experienceQuery)}&category=${encodeURIComponent(state.experienceCategory)}`);
        render();
        break;
    }
  } catch (error) { flash(error.message,true); }
  finally { delete form.dataset.pending; }
});

editor.addEventListener("change", async event => {
  const form = event.target.form;
  if (form?.dataset.kind === "models") {
    if (event.target.name === "type") {
      form.querySelector(".model-chat-options").hidden = ["asr","search"].includes(event.target.value);
      form.querySelector(".model-asr-options").hidden = event.target.value !== "asr";
      form.querySelector(".model-search-options").hidden = event.target.value !== "search";
      form.querySelector(".model-catalog").hidden = event.target.value === "search";
      const name = form.elements.name;
      name.placeholder = event.target.value === "search" ? "如 deepseek-search" : "从供应商列表选择，或手动输入模型 ID";
      if (event.target.value === "search" && !name.value) name.value = "web-search";
    }
    if (["provider","type","asr_protocol"].includes(event.target.name)) {
      ++catalogRequest;
      form.querySelector("[data-catalog-picker]").replaceChildren();
      form.querySelector("[data-catalog-status]").textContent = "";
      const control = form.querySelector('[data-action="fetch-models"]');
      const dashscope = dashscopeCatalog(form);
      control.lastChild.textContent = dashscope ? "查看百炼实时模型" : "获取供应商模型";
      control.disabled = false;
      if (event.target.name !== "provider" && form.dataset.catalogSelected === form.elements.name.value) {
        if (form.elements.label.value === form.elements.name.value.slice(0,100)) form.elements.label.value = "";
        form.elements.name.value = "";
        delete form.dataset.catalogSelected;
      }
      if (dashscope) await fetchProviderModels(control);
    } else if (event.target.name === "catalog_model" && event.target.value) {
      const {name,label} = form.elements;
      if (!label.value.trim() || label.value === name.value.slice(0,100)) {
        label.value = event.target.value.slice(0,100);
      }
      name.value = event.target.value;
      form.dataset.catalogSelected = event.target.value;
    }
    return;
  }
  if (event.target.id !== "resume-file") return;
  const file = event.target.files[0];
  if (!file) return;
  form.querySelector('button[type="submit"],button:not([type])').disabled = true;
  try {
    const result = await api("/extract","POST",file);
    form.elements.text.value = result.text;
    if (form.elements.analysis) form.elements.analysis.value = "";
    if (!form.elements.name.value) form.elements.name.value = file.name.replace(/\.[^/.]+$/,"");
  } catch (error) { flash(error.message,true); }
  finally { form.querySelector('button[type="submit"],button:not([type])').disabled = false; }
});

document.addEventListener("change", event => {
  if (event.target.matches("[data-audio-source]")) interviewAudio.controls("source",event.target.value);
  else if (event.target.matches("[data-audio-language]")) interviewAudio.controls("language",event.target.value);
  else if (event.target.matches("[data-audio-mode]")) interviewAudio.controls("mode",event.target.value);
  else if (event.target.matches("[data-audio-auto]")) interviewAudio.setAutomatic(event.target.checked);
});
document.addEventListener("input", event => {
  if (event.target.matches('[data-form="answer"] textarea') && !event.target.value.trim()) answerAudioQuestion();
});
window.addEventListener("hashchange", () => {
  if (location.hash !== `#interviews/${state.item?.id}`) {
    interviewAudio.selectInterview(null);
    stopScreenShare();
  }
  navigate();
});
window.addEventListener("pagehide", () => { interviewAudio.selectInterview(null); stopScreenShare(); });
window.addEventListener("pageshow", event => { if (event.persisted) render(); });
refresh().then(navigate).catch(error => { render(); if (!error.message.includes("登录")) flash(error.message,true); });
