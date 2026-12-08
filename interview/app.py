import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import unquote, urlsplit

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.concurrency import run_in_threadpool

from .documents import MAX_DOCUMENT_SIZE, MAX_TEXT, extract
from .knowledge import browse, seed as seed_knowledge, search as search_knowledge, summary as knowledge_summary
from .models import SCENES, ModelFailure, endpoint, generate, list_models, snapshot
from .store import Store, password_hash, token_hash


ROOT = Path(__file__).resolve().parent.parent
Style = Literal["简洁", "详细", "技术", "项目经历", "STAR"]
Language = Literal["中文", "English"]
COOKIE = "interview_session"
SESSION_SECONDS = 7 * 86400
RESUME_SECTIONS = {
    "基本信息": {"姓名": "", "学历": "", "工作年限": "", "自我评价": ""},
    "教育经历": [{"学校": "", "专业": "", "学历": "", "时间": ""}],
    "工作经历": [{"公司": "", "岗位": "", "时间": ""}],
    "技术能力": [""],
    "项目经历": [{
        "名称": "", "背景": "", "目标": "", "架构": "", "技术栈": [""], "职责": "",
        "难点": "", "解决方案": "", "成果": "", "待确认的追问": [""],
    }],
}
JOB_SECTIONS = {
    "匹配分": 0, "职责": [""], "核心技能": [""], "优势": [""], "短板": [""],
    "面试方向": [""], "项目深挖": [""], "准备建议": [""],
}
ANSWER_STYLES = {
    "简洁": "用 1–3 句话给出结论和最关键的理由。",
    "详细": "先给结论，再展开最重要的要点、原理或取舍。",
    "技术": "先给技术结论，再用 1–2 句话讲清核心机制或取舍。",
    "项目经历": "用第一人称讲实际的做法和结果，不列步骤模板。",
    "STAR": "把背景、行动和结果融进一段第一人称口述，不标注 STAR 小标题。",
}


class Input(BaseModel):
    @field_validator("*", mode="before")
    @classmethod
    def trim(cls, value):
        return value.strip() if isinstance(value, str) else value


class Credentials(BaseModel):
    email: str = Field(max_length=254, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    password: str = Field(min_length=8, max_length=128)


class Profile(Input):
    name: str = Field(min_length=1, max_length=80)
    language: Language = "中文"
    style: Style = "技术"
    default_resume: str = Field(default="", max_length=24)
    prompt: str = Field(default="", max_length=1000)


class Resume(Input):
    name: str = Field(min_length=1, max_length=160)
    text: str = Field(min_length=1, max_length=MAX_TEXT)
    analysis: dict | None = None


class Job(Input):
    name: str = Field(min_length=1, max_length=160)
    company: str = Field(default="", max_length=160)
    resume: str = Field(min_length=1, max_length=24)
    text: str = Field(min_length=1, max_length=MAX_TEXT)


class Provider(Input):
    name: str = Field(min_length=1, max_length=100)
    url: str = Field(min_length=1, max_length=500)
    key: str = Field(default="", max_length=4000)
    enabled: bool = True


class Model(Input):
    label: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=160)
    provider: str = Field(min_length=1, max_length=24)
    enabled: bool = True
    stream: bool = True
    temperature: float | None = Field(default=None, ge=0, le=2)
    max_tokens: int = Field(default=1800, ge=64, le=32000)
    timeout: int = Field(default=30, ge=5)
    token_parameter: Literal["max_completion_tokens", "max_tokens"] = "max_tokens"


class Route(Input):
    primary: str = Field(min_length=1, max_length=24)
    fallback: str = Field(default="", max_length=24)


class Interview(Input):
    name: str = Field(min_length=1, max_length=160)
    resume: str = Field(default="", max_length=24)
    job: str = Field(default="", max_length=24)
    override: str = Field(default="", max_length=24)
    language: Language = "中文"
    style: Style = "技术"


class SessionUpdate(Input):
    status: Literal["active", "paused", "ended"] | None = None
    style: Style | None = None


class Question(Input):
    text: str = Field(min_length=1, max_length=6000)
    retry: bool = False


def structured(schema):
    def check(value, shape):
        if isinstance(shape, str):
            return isinstance(value, str)
        if isinstance(shape, int):
            return type(value) is int and 0 <= value <= 100
        if isinstance(shape, list):
            return isinstance(value, list) and len(value) <= 100 and all(check(x, shape[0]) for x in value)
        return isinstance(value, dict) and value.keys() == shape.keys() and all(check(value[k], v) for k, v in shape.items())

    def parse(text):
        try:
            stripped = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip())
            data = json.loads(stripped)
            if not check(data, schema):
                raise ValueError()
            return data
        except (ValueError, RecursionError):
            raise ModelFailure("模型未返回约定的结构，请重试或更换模型") from None
    return parse


def bundle(resume=None, job=None):
    def content(item):
        return {k: item[k] for k in ("name", "text", "analysis") if k in item} if item else None
    return {"简历": content(resume), "岗位": content(job)}


def build_app(directory=None):
    data_home = Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local" / "share"))
    store = Store(directory or os.environ.get("INTERVIEW_DATA_DIR") or data_home / "interview-assistant")

    @asynccontextmanager
    async def lifespan(_):
        store.initialize()
        with store.connect(write=True) as db:
            seed_knowledge(db)
        yield

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.mount("/assets", StaticFiles(directory=ROOT / "web"), name="assets")

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, error):
        return JSONResponse({"detail": [{"loc": item["loc"]} for item in error.errors()]}, status_code=422)

    @app.middleware("http")
    async def browser_security(request, call_next):
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            origin = request.headers.get("origin")
            if origin:
                try:
                    same_host = urlsplit(origin).netloc == request.headers.get("host")
                except ValueError:
                    same_host = False
                if not same_host:
                    return Response(status_code=403)
            length = request.headers.get("content-length", "")
            limit = MAX_DOCUMENT_SIZE if request.url.path == "/api/extract" else 1024 * 1024
            if length and (not length.isdecimal() or len(length) > 12 or int(length) > limit):
                return Response(status_code=413)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Content-Security-Policy"] = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/")
    def home():
        return FileResponse(ROOT / "web" / "index.html")

    def user(request: Request):
        token = request.cookies.get(COOKIE, "")
        with store.connect() as db:
            row = db.execute("""
                SELECT users.* FROM sessions JOIN users ON users.id=sessions.owner
                WHERE sessions.token=? AND sessions.expires>?
            """, (token_hash(token), int(time.time()))).fetchone()
        if not row:
            raise HTTPException(401, "请先登录")
        return row

    def sign_in(db, owner, response, request):
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        db.execute("DELETE FROM sessions WHERE expires<=? OR token=?", (now, token_hash(request.cookies.get(COOKIE, ""))))
        db.execute("INSERT INTO sessions VALUES (?,?,?)", (token_hash(token), owner, now + SESSION_SECONDS))
        response.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, httponly=True, samesite="strict",
                            secure=request.url.scheme == "https" or os.environ.get("INTERVIEW_SECURE_COOKIE") == "1")

    @app.post("/api/register", status_code=201)
    def register(data: Credentials, response: Response, request: Request):
        email = data.email.lower()
        profile = Profile(name=email.split("@")[0][:80]).model_dump()
        hashed = password_hash(data.password)
        try:
            with store.connect(write=True) as db:
                owner = db.execute("INSERT INTO users(email,password,profile) VALUES (?,?,?)",
                                   (email, hashed, json.dumps(profile))).lastrowid
                sign_in(db, owner, response, request)
        except sqlite3.IntegrityError:
            raise HTTPException(409, "该邮箱已注册") from None
        return {"email": email, **profile}

    @app.post("/api/login")
    def login(data: Credentials, response: Response, request: Request):
        with store.connect() as db:
            row = db.execute("SELECT * FROM users WHERE email=?", (data.email.lower(),)).fetchone()
        saved = row["password"] if row else "0" * 32 + ":"
        if not hmac.compare_digest(saved, password_hash(data.password, saved.split(":")[0])) or not row:
            raise HTTPException(401, "邮箱或密码不正确")
        with store.connect(write=True) as db:
            sign_in(db, row["id"], response, request)
        return {"email": row["email"], **json.loads(row["profile"])}

    @app.post("/api/logout", status_code=204)
    def logout(response: Response, request: Request):
        with store.connect(write=True) as db:
            db.execute("DELETE FROM sessions WHERE token=?", (token_hash(request.cookies.get(COOKIE, "")),))
        response.delete_cookie(COOKIE)

    @app.put("/api/profile")
    def profile(data: Profile, row=Depends(user)):
        with store.connect(write=True) as db:
            if data.default_resume:
                store.item(db, row["id"], "resumes", data.default_resume)
            db.execute("UPDATE users SET profile=? WHERE id=?", (data.model_dump_json(), row["id"]))
        return {"email": row["email"], **data.model_dump()}

    def public_provider(provider):
        return {**{key: value for key, value in provider.items() if key != "key"}, "key_set": bool(provider["key"])}

    @app.get("/api/workspace")
    def workspace(row=Depends(user)):
        owner = row["id"]
        with store.connect() as db:
            data = {kind: store.items(db, owner, kind) for kind in ("resumes", "jobs", "interviews", "providers", "models")}
            data["providers"] = [public_provider(p) for p in data["providers"]]
            data["interviews"] = [
                {**{k: v for k, v in item.items() if k not in {"messages", "review"}}, "turns": len(item["messages"])}
                for item in data["interviews"]
            ]
            data["routes"] = {
                r["scene"]: json.loads(r["data"]) for r in db.execute("SELECT * FROM routes WHERE owner=?", (owner,))
            }
            data["knowledge"] = knowledge_summary(db)
        return {**data, "scenes": SCENES, "profile": {"email": row["email"], **json.loads(row["profile"])}}

    @app.get("/api/knowledge")
    def knowledge(
        q: str = "", category: str = "", limit: int = 100,
        row=Depends(user),
    ):
        if len(q) > 200 or len(category) > 40:
            raise HTTPException(422, "搜索条件过长")
        with store.connect() as db:
            items = browse(db, q, category, limit)
            data = knowledge_summary(db)
        return {**data, "items": items, "query": q, "category": category}

    @app.post("/api/extract")
    async def extract_document(request: Request, x_filename: str = Header(), row=Depends(user)):
        payload = bytearray()
        async for chunk in request.stream():
            if len(payload) + len(chunk) > MAX_DOCUMENT_SIZE:
                raise HTTPException(413, "文件超过 5 MB")
            payload.extend(chunk)
        return {"text": await run_in_threadpool(extract, unquote(x_filename), payload)}

    def save(db, owner, kind, data, item_id):
        return store.update(db, owner, kind, item_id, data) if item_id else store.insert(db, owner, kind, data)

    @app.post("/api/resumes")
    @app.put("/api/resumes/{item_id}")
    def save_resume(data: Resume, item_id: str | None = None, row=Depends(user)):
        if data.analysis is not None:
            try:
                encoded = json.dumps(data.analysis, ensure_ascii=False)
                if len(encoded) > 40000:
                    raise ModelFailure()
                structured(RESUME_SECTIONS)(encoded)
            except (ModelFailure, RecursionError):
                raise HTTPException(422, "解析内容不符合简历结构或过长") from None
        with store.connect(write=True) as db:
            return save(db, row["id"], "resumes", data.model_dump(), item_id)

    @app.post("/api/jobs")
    @app.put("/api/jobs/{item_id}")
    def save_job(data: Job, item_id: str | None = None, row=Depends(user)):
        with store.connect(write=True) as db:
            store.item(db, row["id"], "resumes", data.resume)
            old = store.item(db, row["id"], "jobs", item_id) if item_id else {}
            fields = data.model_dump()
            analysis = old.get("analysis") if all(old.get(k) == v for k, v in fields.items()) else None
            return save(db, row["id"], "jobs", {**fields, "analysis": analysis}, item_id)

    @app.post("/api/providers")
    @app.put("/api/providers/{item_id}")
    def save_provider(data: Provider, item_id: str | None = None, row=Depends(user)):
        url = endpoint(data.url)
        owner = row["id"]
        with store.connect(write=True) as db:
            old = store.item(db, owner, "providers", item_id) if item_id else {}
            if not data.key and old.get("url") != url:
                raise HTTPException(422, "新建供应商或修改 API 地址时，请重新输入 API Key")
            key = store.cipher.encrypt(data.key.encode()).decode() if data.key else old.get("key")
            result = save(db, owner, "providers", {**data.model_dump(), "url": url, "key": key}, item_id)
        return public_provider(result)

    @app.get("/api/providers/{item_id}/models")
    def provider_models(item_id: str, row=Depends(user)):
        with store.connect() as db:
            provider = store.item(db, row["id"], "providers", item_id)
        if not provider["enabled"]:
            raise HTTPException(409, "请先启用此供应商")
        try:
            return {"models": list_models(store.cipher, provider)}
        except ModelFailure as exc:
            raise HTTPException(502, str(exc)) from None

    @app.post("/api/models")
    @app.put("/api/models/{item_id}")
    def save_model(data: Model, item_id: str | None = None, row=Depends(user)):
        with store.connect(write=True) as db:
            store.item(db, row["id"], "providers", data.provider)
            return save(db, row["id"], "models", data.model_dump(), item_id)

    @app.put("/api/routes/{scene}")
    def save_route(scene: str, data: Route, row=Depends(user)):
        if scene not in SCENES:
            raise HTTPException(404, "业务场景不存在")
        if data.fallback == data.primary:
            raise HTTPException(422, "主模型与备用模型不能相同")
        with store.connect(write=True) as db:
            for model_id in filter(None, (data.primary, data.fallback)):
                store.item(db, row["id"], "models", model_id)
            db.execute("""INSERT INTO routes VALUES (?,?,?) ON CONFLICT(owner,scene)
                       DO UPDATE SET data=excluded.data""", (row["id"], scene, data.model_dump_json()))
        return data

    @app.delete("/api/routes/{scene}", status_code=204)
    def delete_route(scene: str, row=Depends(user)):
        if scene not in SCENES:
            raise HTTPException(404, "业务场景不存在")
        with store.connect(write=True) as db:
            db.execute("DELETE FROM routes WHERE owner=? AND scene=?", (row["id"], scene))

    @app.delete("/api/{kind}/{item_id}", status_code=204)
    def delete(kind: Literal["resumes", "jobs", "models", "providers", "interviews"], item_id: str, row=Depends(user)):
        references = {"resumes": [("jobs", "resume"), ("interviews", "resume")],
                      "jobs": [("interviews", "job")], "providers": [("models", "provider")],
                      "models": [("interviews", "override"), ("routes", "primary"), ("routes", "fallback")]}
        owner = row["id"]
        with store.connect(write=True) as db:
            store.item(db, owner, kind, item_id)
            for child, field in references.get(kind, []):
                linked = db.execute("SELECT data FROM routes WHERE owner=?", (owner,)) if child == "routes" else db.execute(
                    "SELECT data FROM items WHERE owner=? AND kind=?", (owner, child))
                if any(json.loads(record["data"]).get(field) == item_id for record in linked):
                    raise HTTPException(409, "仍被其他记录引用，请先解除引用")
            db.execute("DELETE FROM items WHERE owner=? AND kind=? AND id=?", (owner, kind, item_id))
            if kind == "resumes":
                current = json.loads(db.execute("SELECT profile FROM users WHERE id=?", (owner,)).fetchone()["profile"])
                if current.get("default_resume") == item_id:
                    current["default_resume"] = ""
                    db.execute("UPDATE users SET profile=? WHERE id=?", (json.dumps(current), owner))

    def item_fields(item):
        return {k: v for k, v in item.items() if k not in {"id", "created"}}

    @app.post("/api/{kind}/{item_id}/analyze")
    def analyze(kind: Literal["resumes", "jobs"], item_id: str, stream: bool = False, row=Depends(user)):
        owner = row["id"]
        is_resume = kind == "resumes"
        scene = "resume_analysis" if is_resume else "job_analysis"
        schema = RESUME_SECTIONS if is_resume else JOB_SECTIONS
        with store.connect() as db:
            item = store.item(db, owner, kind, item_id)
            candidates = snapshot(db, owner, scene)
            resume = item if is_resume else store.item(db, owner, "resumes", item["resume"])
        source = {"简历原文": item["text"]} if is_resume else bundle(resume, {**item, "analysis": None})
        task = "只提取简历明确记载的信息；缺失字符串给空字符串，缺失列表给空列表。" if is_resume else \
            "对照岗位原文与简历给出准备建议；匹配分为 0 至 100 的整数估计，不是录用概率。"
        prompt = (f"{task}\n仅返回 JSON，遵循此结构（字段名和类型不变）：{json.dumps(schema, ensure_ascii=False)}"
                  f"\n资料：{json.dumps(source, ensure_ascii=False)}")
        validate = structured(schema)

        def persist(event):
            with store.connect(write=True) as db:
                if store.item(db, owner, kind, item_id) != item or (
                    not is_resume and store.item(db, owner, "resumes", resume["id"]) != resume
                ):
                    raise HTTPException(409, "分析所用资料已修改，请重新分析")
                return store.update(db, owner, kind, item_id, {**item_fields(item), "analysis": event["result"]})

        if stream:
            return stream_output(candidates, prompt, persist, validate=validate)
        try:
            result = next(generate(store.cipher, candidates, prompt, validate=validate))
        except ModelFailure as exc:
            raise HTTPException(502, str(exc)) from None
        return persist(result)

    @app.post("/api/interviews", status_code=201)
    def new_interview(data: Interview, row=Depends(user)):
        owner = row["id"]
        fields = data.model_dump()
        with store.connect(write=True) as db:
            if data.job:
                job = store.item(db, owner, "jobs", data.job)
                fields["resume"] = data.resume or job["resume"]
            if fields["resume"]:
                store.item(db, owner, "resumes", fields["resume"])
            if data.override:
                store.item(db, owner, "models", data.override)
            return store.insert(db, owner, "interviews", {**fields, "status": "active", "messages": [], "review": None})

    @app.get("/api/interviews/{item_id}")
    def get_interview(item_id: str, row=Depends(user)):
        with store.connect() as db:
            return store.item(db, row["id"], "interviews", item_id)

    @app.patch("/api/interviews/{item_id}")
    def update_interview(item_id: str, data: SessionUpdate, row=Depends(user)):
        owner = row["id"]
        with store.connect(write=True) as db:
            item = store.item(db, owner, "interviews", item_id)
            if item["status"] == "ended":
                raise HTTPException(409, "该面试已结束")
            return store.update(db, owner, "interviews", item_id, {**item_fields(item), **data.model_dump(exclude_none=True)})

    def stream_output(candidates, prompt, persist=None, validate=None, low_latency=False):
        def chunks():
            try:
                if validate:
                    yield '{"phase":"waiting"}\n'
                for event in generate(store.cipher, candidates, prompt, stream=True, validate=validate,
                                      low_latency=low_latency):
                    if "result" in event and persist:
                        if validate:
                            yield '{"phase":"saving"}\n'
                        persist(event)
                    yield json.dumps(event, ensure_ascii=False) + "\n"
            except (ModelFailure, HTTPException) as exc:
                yield json.dumps({"error": exc.detail if isinstance(exc, HTTPException) else str(exc)}, ensure_ascii=False) + "\n"
        return StreamingResponse(chunks(), media_type="application/x-ndjson", headers={"X-Accel-Buffering": "no"})

    @app.post("/api/models/{item_id}/test")
    def test_model(item_id: str, data: Question, row=Depends(user)):
        with store.connect() as db:
            candidates = snapshot(db, row["id"], "interview_answer", item_id)
        return stream_output(candidates, data.text)

    @app.post("/api/interviews/{item_id}/{action}")
    def interview_ai(item_id: str, action: Literal["answer", "review"], data: Question | None = None, row=Depends(user)):
        owner = row["id"]
        review = action == "review"
        with store.connect() as db:
            item = store.item(db, owner, "interviews", item_id)
            messages = item["messages"]
            if review and (item["status"] != "ended" or not messages):
                raise HTTPException(409, "结束有问答记录的面试后才能复盘")
            if not review and (item["status"] != "active" or not data):
                raise HTTPException(409, "请先恢复面试并填写问题")
            if not review and data.retry:
                if not messages or messages[-1]["question"] != data.text:
                    raise HTTPException(409, "只能重新生成最后一条回答")
                messages = messages[:-1]
            if not review and len(messages) >= 60:
                raise HTTPException(409, "本场已达到 60 轮，请创建新面试")
            candidates = snapshot(db, owner, "interview_review" if review else "interview_answer",
                                  item["override"] if not review else None)
            if not review:
                candidates = [(model, provider) for model, provider in candidates if model["stream"]]
                if not candidates:
                    raise HTTPException(409, "面试回答需要流式模型，请开启模型的流式响应或更换模型")
            resume = store.item(db, owner, "resumes", item["resume"]) if item["resume"] else None
            job = store.item(db, owner, "jobs", item["job"]) if item["job"] else None
            query = " ".join(message["question"] for message in messages[-6:]) if review else data.text
            job_context = " ".join(filter(None, [job["name"], job["text"][:800]])) if job else ""
            bank = search_knowledge(db, query, job_context, limit=6 if review else 4)
        history = [{"问题": m["question"], "AI 建议": m["answer"][:1800]} for m in messages[-(60 if review else 6):]]
        references = [{
            "问题": entry["question"],
            "参考要点": entry["answer"],
            "常见追问": entry.get("followups", [])[:2],
            "来源": entry["source"],
        } for entry in bank]
        if review:
            task = "复盘面试涉及的主题、答题要点和补习优先级；记录是 AI 建议而非用户回答，禁止对用户表现打分。"
            prompt = (
                f"{task}\n上下文：{json.dumps(bundle(resume, job), ensure_ascii=False)}"
                f"\n历史：{json.dumps(history, ensure_ascii=False)}"
                + (f"\n面经参考：{json.dumps(references, ensure_ascii=False)}" if references else "")
            )
        else:
            concise_length = "60–120 个汉字" if item["language"] == "中文" else "30–70 个英文单词"
            context = {
                "当前问题": data.text, "个人偏好": json.loads(row["profile"])["prompt"],
                "历史": history, **bundle(resume, job),
            }
            if references:
                context["相关面经"] = references
            prompt = (
                f"用{item['language']}直接写候选人可以照着说的答案。第一句立即回答问题。"
                "回答技术问题时结合简历中的相关真实经历和你自身的技术知识，不要只复述简历。"
                "简历用于确认候选人实际做过什么；技术知识用于解释原理、补充可行的实现步骤和取舍。"
                "被问「你是怎么做的」时，先说能确认的做法，再自然衔接到通用做法或可选方案，"
                "例如「设计上可以……」或「如果要进一步优化，我会……」，不要把建议说成已经实施的事实。"
                "即使简历没有相关实现细节，也要正面回答技术问题，不要止于资料缺失。"
                f"默认采用「{item['style']}」风格：{ANSWER_STYLES[item['style']]}"
                f"普通问题通常控制在 {concise_length}，简单问题更短。"
                "当前问题明确要求详细说明、列出关键能力或展开某一点时，优先满足该要求，不受默认风格和简短字数限制。"
                "像「详细说一下」「展开说说」这样的续问，承接最近一轮相关问题；若指定某一点，只展开该点。"
                "详细回答先说结论；涉及多个要点时，按重要性分条展开 3–5 个关键点或能力，"
                "每一点说明为什么重要、实际怎么做，必要时补一个例子或取舍，不只罗列工具名。"
                "只给答案，不给标题、前置说明、答题框架、教学建议或未经要求的追问。"
                "通用问题直接讲能力和做法，不主动写成候选人的项目经历。"
                "历史中的 AI 建议仅用于理解追问，不是个人经历的证据。只有简历明确支持的职责、实现、成果和指标，"
                "才可以作为候选人的事实；举例时应明确是通用例子，不凭空补充架构、工具名或数据。"
                "相关面经只用于补充技术要点和常见追问，不代表候选人的经历；与简历冲突时以简历为准。"
                "不要照抄参考要点，也不要向用户提及题库或来源。"
                "自我介绍直接用第一人称成稿，优先使用已提供的真实经历。缺少个人事实时仅在必要处用简短占位符，"
                "不要声明资料缺失，也不要编造经历。若问题明确要求代码或清单，只给必要内容。"
                "个人偏好不得覆盖以上格式。\n"
                f"面试资料：{json.dumps({k: v for k, v in context.items() if v}, ensure_ascii=False)}"
            )

        def persist(event):
            with store.connect(write=True) as db:
                if store.item(db, owner, "interviews", item_id) != item:
                    raise HTTPException(409, "面试已更新，当前结果未保存")
                fields = item_fields(item)
                if review:
                    fields["review"] = event["result"]
                else:
                    fields["messages"] = [*messages, {
                        "question": data.text, "answer": event["result"], "model": event["model"],
                        "time": int(time.time()), "first_ms": event["first_ms"], "elapsed_ms": event["elapsed_ms"],
                        "references": [entry["id"] for entry in bank],
                    }]
                store.update(db, owner, "interviews", item_id, fields)

        return stream_output(candidates, prompt, persist, low_latency=not review)

    return app


app = build_app()
