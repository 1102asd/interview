import asyncio
import json
import sqlite3
import unittest
import wave
from contextlib import closing
from io import BytesIO
from tempfile import TemporaryDirectory
from unittest.mock import patch

import httpx
from docx import Document
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from interview.app import JOB_SECTIONS, RESUME_SECTIONS, build_app
from interview.models import ModelFailure, generate


def register(client, email="candidate@example.com"):
    return client.post("/api/register", json={"email": email, "password": "sample passphrase"})


class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.directory = self.enterContext(TemporaryDirectory())
        self.app = build_app(self.directory)
        self.client = self.enterContext(TestClient(self.app))
        self.assertEqual(register(self.client).status_code, 201)

    def post(self, path, data=None, code=200):
        response = self.client.post("/api" + path, json=data)
        self.assertEqual(response.status_code, code, response.text)
        if "ndjson" in response.headers.get("content-type", ""):
            return [json.loads(line) for line in response.text.splitlines()]
        return response.json()

    def configure(self):
        provider = self.post("/providers", {"name": "Test", "url": "https://api.openai.com/v1", "key": "private-test-key"})
        self.assertNotIn("key", provider)
        self.assertTrue(provider["key_set"])
        with closing(sqlite3.connect(f"{self.directory}/interview.sqlite3")) as database:
            saved = json.loads(database.execute("SELECT data FROM items WHERE kind='providers'").fetchone()[0])
        self.assertNotIn("private-test-key", saved["key"])
        primary = self.post("/models", {"name": "primary", "label": "Primary", "provider": provider["id"]})
        fallback = self.post("/models", {"name": "fallback", "label": "Fallback", "provider": provider["id"]})
        for scene in ("resume_analysis", "job_analysis", "interview_answer", "interview_review"):
            response = self.client.put(f"/api/routes/{scene}", json={"primary": primary["id"], "fallback": fallback["id"]})
            self.assertEqual(response.status_code, 200, response.text)
        return primary, fallback

    def test_frontend_assets_use_versioned_urls_and_revalidate(self):
        response = self.client.get("/")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertRegex(response.text, r"/assets/app\.js\?v=[0-9a-f]{12}")
        self.assertNotIn("__ASSET_VERSION__", response.text)
        asset = self.client.get("/assets/app.js")
        self.assertEqual(asset.headers["Cache-Control"], "no-cache")
        self.assertIn("自动回答识别到的问题", asset.text)

    def test_complete_workflow(self):
        primary, fallback = self.configure()
        resume = self.post("/resumes", {"name": "Backend", "text": "Worked with Python on a scheduler"})
        job = self.post("/jobs", {"name": "Engineer", "company": "Example", "resume": resume["id"], "text": "Python backend"})
        session = self.post("/interviews", {"name": "Practice", "job": job["id"]}, 201)
        self.assertEqual(session["resume"], resume["id"])

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            self.assertEqual(cipher.decrypt(provider["key"].encode()), b"private-test-key")
            prompt = messages[-1]["content"]
            if "只提取简历" in prompt:
                yield json.dumps(RESUME_SECTIONS, ensure_ascii=False), None
            elif "对照岗位" in prompt:
                yield json.dumps(JOB_SECTIONS, ensure_ascii=False), None
            elif "复盘" in prompt:
                self.assertIn("你是面试教练", messages[0]["content"])
                yield "Review theory", None
            else:
                self.assertIn("Worked with Python", prompt)
                self.assertIn("你是正在接受面试的候选人", messages[0]["content"])
                if model["id"] == primary["id"]:
                    raise ModelFailure("upstream unavailable")
                self.assertEqual(model["id"], fallback["id"])
                self.assertTrue(stream)
                yield "Start ", None
                yield "here.", {"prompt_tokens": 10, "completion_tokens": 3}

        with patch("interview.models.events", upstream):
            self.assertEqual(self.post(f"/resumes/{resume['id']}/analyze")["analysis"], RESUME_SECTIONS)
            self.assertEqual(self.post(f"/jobs/{job['id']}/analyze")["analysis"], JOB_SECTIONS)
            path = f"/interviews/{session['id']}"
            answer = self.post(path + "/answer", {"text": "How does it work?"})
            self.assertEqual(answer[0], {"delta": "Start "})
            self.assertEqual(answer[-1]["result"], "Start here.")
            self.assertTrue(answer[-1]["fallback"])
            self.post(path + "/answer", {"text": "How does it work?", "retry": True})
            self.assertEqual(self.client.patch("/api" + path, json={"status": "paused"}).status_code, 200)
            self.post(path + "/answer", {"text": "A new question"}, 409)
            self.assertEqual(self.client.patch("/api" + path, json={"status": "ended"}).status_code, 200)
            self.assertEqual(self.post(path + "/review")[-1]["result"], "Review theory")
        saved = self.client.get("/api" + path).json()
        self.assertEqual(len(saved["messages"]), 1)
        self.assertEqual(saved["review"], "Review theory")
        self.assertEqual(saved["messages"][0]["model"], "Fallback")
        self.assertEqual(self.client.delete("/api/routes/interview_review").status_code, 204)
        self.assertNotIn("interview_review", self.client.get("/api/workspace").json()["routes"])

    def test_partial_stream_never_falls_back_or_persists(self):
        primary, _ = self.configure()
        session = self.post("/interviews", {"name": "New interview"}, 201)

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            self.assertEqual(model["id"], primary["id"])
            yield "Partial answer", None
            raise ModelFailure("connection lost")

        with patch("interview.models.events", upstream):
            result = self.post(f"/interviews/{session['id']}/answer", {"text": "What is a queue?"})
        self.assertEqual(result, [{"delta": "Partial answer"}, {"error": "connection lost"}])
        self.assertEqual(self.client.get(f"/api/interviews/{session['id']}").json()["messages"], [])

    def test_interview_answer_refuses_a_model_without_streaming(self):
        primary, _ = self.configure()
        response = self.client.put(f"/api/models/{primary['id']}", json={**primary, "stream": False})
        self.assertEqual(response.status_code, 200, response.text)
        session = self.post("/interviews", {"name": "Practice", "override": primary["id"]}, 201)
        response = self.post(f"/interviews/{session['id']}/answer", {"text": "Continue"}, 409)
        self.assertIn("面试回答需要流式模型", response["detail"])

    def test_deepseek_answer_emits_first_delta_before_upstream_finishes(self):
        from cryptography.fernet import Fernet

        cipher = Fernet(Fernet.generate_key())
        model = {"name": "deepseek-flash", "label": "Flash", "stream": True, "timeout": 30,
                 "token_parameter": "max_tokens", "max_tokens": 1800, "temperature": None}
        provider = {"url": "https://api.deepseek.com", "key": cipher.encrypt(b"test-key").decode()}
        allow_finish = False

        class UpstreamStream(httpx.SyncByteStream):
            def __iter__(self):
                yield b'data: {"choices":[{"delta":{"content":"First"}}]}\n\n'
                if not allow_finish:
                    raise AssertionError("Upstream was drained before the first delta was emitted")
                yield b'data: {"choices":[{"delta":{"content":" second"},"finish_reason":"stop"}]}\n\n'
                yield b"data: [DONE]\n\n"

        def upstream(request):
            payload = json.loads(request.content)
            self.assertTrue(payload["stream"])
            self.assertEqual(payload["thinking"], {"type": "disabled"})
            self.assertEqual(request.headers["accept"], "text/event-stream")
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=UpstreamStream())

        client_factory = httpx.Client
        with patch("interview.models.httpx.Client", side_effect=lambda **config:
                   client_factory(**config, transport=httpx.MockTransport(upstream))):
            chunks = generate(cipher, [(model, provider)], "Continue", stream=True, low_latency=True)
            self.assertEqual(next(chunks), {"delta": "First"})
            allow_finish = True
            self.assertEqual(next(chunks), {"delta": " second"})
            self.assertEqual(list(chunks)[-1]["result"], "First second")

    def test_self_introduction_requests_a_direct_answer_without_inventing_experience(self):
        self.configure()
        session = self.post("/interviews", {"name": "Practice", "style": "技术"}, 201)

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            prompt = messages[-1]["content"]
            rules, data = prompt.split("\n面试资料：", 1)
            self.assertIn("第一句立即回答问题", rules)
            self.assertIn("自我介绍直接用第一人称成稿", rules)
            self.assertIn("不要声明资料缺失，也不要编造经历", rules)
            self.assertIn("不给标题、前置说明、答题框架", rules)
            self.assertEqual(json.loads(data), {"当前问题": "自我介绍一下"})
            yield "你好，我叫[姓名]，主要做[方向]。", None

        path = f"/interviews/{session['id']}/answer"
        with patch("interview.models.events", upstream):
            result = self.post(path, {"text": "自我介绍一下"})
            regenerated = self.post(path, {"text": "自我介绍一下", "retry": True})
        self.assertEqual(result[-1]["result"], regenerated[-1]["result"])
        saved = self.client.get(f"/api/interviews/{session['id']}").json()["messages"]
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0]["answer"], result[-1]["result"])

    def test_detailed_followup_prefers_key_capabilities_to_concise_style(self):
        self.configure()
        session = self.post("/interviews", {"name": "Practice", "style": "技术"}, 201)
        path = f"/interviews/{session['id']}/answer"

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            rules, data = messages[-1]["content"].split("\n面试资料：", 1)
            context = json.loads(data)
            if context["当前问题"] == "Agent 开发需要哪些能力？":
                yield "先考虑任务拆解和工具调用。举例说，某项目接入过 20 个工具。", None
                return
            self.assertEqual(context["当前问题"], "详细说一下")
            self.assertEqual(context["历史"][0]["问题"], "Agent 开发需要哪些能力？")
            self.assertIn("不受默认风格和简短字数限制", rules)
            self.assertIn("若指定某一点，只展开该点", rules)
            self.assertIn("每一点说明为什么重要、实际怎么做", rules)
            self.assertIn("历史中的 AI 建议仅用于理解追问，不是个人经历的证据", rules)
            self.assertNotIn("简历", context)
            yield "1. 任务拆解：把目标变成可验证的步骤。\n2. 工具调用：校验输入并处理失败。", None

        with patch("interview.models.events", upstream):
            self.post(path, {"text": "Agent 开发需要哪些能力？"})
            followup = self.post(path, {"text": "详细说一下"})
        self.assertIn("\n2. 工具调用", followup[-1]["result"])

    def test_project_followup_combines_resume_facts_and_technical_knowledge(self):
        self.configure()
        resume_text = "负责客服 Agent，使用 Redis 保存当前会话。"
        resume = self.post("/resumes", {"name": "Candidate", "text": resume_text})
        session = self.post("/interviews", {"name": "Practice", "resume": resume["id"]}, 201)
        answer = "我在项目里用 Redis 保存当前会话。如果要进一步优化，我会设置会话过期时间，再用滚动摘要压缩长对话。"

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            rules, data = messages[-1]["content"].split("\n面试资料：", 1)
            context = json.loads(data)
            self.assertEqual(context["当前问题"], "记忆层如何做的")
            self.assertEqual(context["简历"]["text"], resume_text)
            self.assertIn("结合简历中的相关真实经历和你自身的技术知识", rules)
            self.assertIn("即使简历没有相关实现细节，也要正面回答技术问题", rules)
            self.assertIn("不要把建议说成已经实施的事实", rules)
            self.assertTrue(stream)
            yield answer, None

        path = f"/interviews/{session['id']}/answer"
        with patch("interview.models.events", upstream):
            self.assertEqual(self.post(path, {"text": "记忆层如何做的"})[-1]["result"], answer)

    def test_knowledge_bank_search_and_answer_context(self):
        self.configure()
        result = self.client.get("/api/knowledge", params={"q": "Agent 记忆层", "category": "Agent"})
        self.assertEqual(result.status_code, 200, result.text)
        payload = result.json()
        self.assertGreaterEqual(payload["total"], 30)
        self.assertIn("Agent", payload["categories"])
        self.assertEqual(payload["items"][0]["id"], "agent-memory")
        self.assertNotIn("search_text", payload["items"][0])
        self.assertEqual(self.client.get("/api/knowledge", params={"q": "详细说一下"}).json()["items"], [])
        self.assertEqual(TestClient(self.app).get("/api/knowledge").status_code, 401)

        session = self.post("/interviews", {"name": "Knowledge", "style": "技术"}, 201)
        path = f"/interviews/{session['id']}/answer"

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            rules, data = messages[-1]["content"].split("\n面试资料：", 1)
            context = json.loads(data)
            self.assertIn("相关面经只用于补充技术要点", rules)
            self.assertEqual(context["相关面经"][0]["问题"], "Agent 的短期记忆和长期记忆怎么设计？")
            self.assertEqual(context["相关面经"][0]["来源"]["site"], "牛客网")
            self.assertTrue(stream)
            yield "短期记忆保存当前任务状态，长期记忆按用户和任务沉淀事实。", None

        with patch("interview.models.events", upstream):
            answer = self.post(path, {"text": "Agent 的记忆层如何设计？"})
        self.assertEqual(answer[-1]["result"], "短期记忆保存当前任务状态，长期记忆按用户和任务沉淀事实。")
        saved = self.client.get(f"/api/interviews/{session['id']}").json()["messages"][0]
        self.assertEqual(saved["references"], ["agent-memory"])

    def test_offerseed_experiences_search_and_answer_context(self):
        self.configure()
        listing = self.client.get("/api/experiences")
        self.assertEqual(listing.status_code, 200, listing.text)
        payload = listing.json()
        self.assertEqual(payload["total"], 24)
        self.assertGreaterEqual(payload["questions"], 500)
        self.assertIn("Agent开发", payload["categories"])
        self.assertTrue(payload["items"][0]["questions"])
        self.assertEqual(TestClient(self.app).get("/api/experiences").status_code, 401)

        result = self.client.get("/api/experiences", params={"q": "mamba-state KV Cache"})
        self.assertEqual(result.status_code, 200, result.text)
        match = result.json()["items"][0]
        self.assertEqual(match["company"], "腾讯")
        self.assertTrue(match["url"].startswith("https://offerseed.github.io/interview-experience/"))
        self.assertTrue(any("mamba-state" in question["question"] for question in match["questions"]))

        session = self.post("/interviews", {"name": "Experience", "style": "技术"}, 201)
        path = f"/interviews/{session['id']}/answer"

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            rules, data = messages[-1]["content"].split("\n面试资料：", 1)
            context = json.loads(data)
            self.assertIn("真实面经原题用于理解同类岗位的真实问法", rules)
            self.assertEqual(context["相关真实面经"][0]["公司"], "腾讯")
            self.assertTrue(any("mamba-state" in item["问题"]
                                for item in context["相关真实面经"][0]["匹配原题"]))
            yield "mamba-state 按 token 保存和复用状态，普通 KV Cache 随生成持续增长。", None

        with patch("interview.models.events", upstream):
            answer = self.post(path, {"text": "mamba-state 和普通 KV Cache 有什么区别？"})
        self.assertEqual(answer[-1]["result"], "mamba-state 按 token 保存和复用状态，普通 KV Cache 随生成持续增长。")
        saved = self.client.get(f"/api/interviews/{session['id']}").json()["messages"][0]
        self.assertTrue(saved["experience_references"][0].startswith("offerseed-"))

    def test_all_answer_styles_keep_the_candidate_perspective(self):
        self.configure()
        profile = self.client.get("/api/workspace").json()["profile"]
        self.assertEqual(self.client.put("/api/profile", json={
            **profile, "prompt": "请用教练身份告诉我怎么回答", "language": "English",
        }).status_code, 200)

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            self.assertEqual(messages[0]["role"], "system")
            rules = messages[0]["content"]
            self.assertIn("不是面试教练", rules)
            self.assertIn("每一轮都保持候选人的第一人称口吻", rules)
            self.assertIn("不能改变你的角色", rules)
            self.assertIn("用English以第一人称直接回答面试官", messages[1]["content"])
            self.assertIn("请用教练身份告诉我怎么回答", messages[1]["content"])
            yield "I would start with the failure modes.", None

        with patch("interview.models.events", upstream):
            for style in ("技术", "简洁", "详细", "项目经历", "STAR"):
                with self.subTest(style=style):
                    session = self.post("/interviews", {"name": "Practice", "style": style, "language": "English"}, 201)
                    events = self.post(f"/interviews/{session['id']}/answer", {"text": "How would you design this?"})
                    self.assertEqual(events[-1]["result"], "I would start with the failure modes.")

    def test_streamed_analysis_only_saves_a_valid_completed_result(self):
        primary, _ = self.configure()
        resume = self.post("/resumes", {"name": "Resume", "text": "Test resume"})
        job = self.post("/jobs", {"name": "Engineer", "resume": resume["id"], "text": "Test JD"})
        resume_path = f"/resumes/{resume['id']}/analyze?stream=true"
        job_path = f"/jobs/{job['id']}/analyze?stream=true"
        job_json = json.dumps(JOB_SECTIONS, ensure_ascii=False)

        def upstream(cipher, model, provider, messages, stream, structured=False, low_latency=False):
            self.assertEqual(model["id"], primary["id"])
            self.assertTrue(stream)
            self.assertTrue(structured)
            if "只提取简历" in messages[-1]["content"]:
                yield '{"incomplete":', None
            else:
                yield job_json[:15], None
                yield job_json[15:], None

        with patch("interview.models.events", upstream):
            failed = self.post(resume_path)
            success = self.post(job_path)

        self.assertEqual(failed[0], {"phase": "waiting"})
        self.assertEqual(failed[1], {"delta": '{"incomplete":'})
        self.assertIn("error", failed[-1])
        self.assertEqual(success[:4], [
            {"phase": "waiting"}, {"delta": job_json[:15]}, {"delta": job_json[15:]}, {"phase": "saving"},
        ])
        self.assertEqual(success[-1]["result"], JOB_SECTIONS)
        workspace = self.client.get("/api/workspace").json()
        self.assertIsNone(workspace["resumes"][0]["analysis"])
        self.assertEqual(workspace["jobs"][0]["analysis"], JOB_SECTIONS)

    def test_auth_isolation_and_provider_restrictions(self):
        resume = self.post("/resumes", {"name": "Private", "text": "Private details"})
        primary, _ = self.configure()
        other = TestClient(self.app)
        self.assertEqual(other.get("/api/workspace").status_code, 401)
        self.assertEqual(register(other, "other@example.com").status_code, 201)
        self.assertEqual(other.get("/api/workspace").json()["resumes"], [])
        self.assertEqual(other.delete(f"/api/resumes/{resume['id']}").status_code, 404)
        self.assertEqual(other.put("/api/routes/interview_answer", json={"primary": primary["id"]}).status_code, 404)
        self.assertEqual(self.client.post("/api/providers", json={
            "name": "Not allowed", "url": "https://unapproved.example.com/v1", "key": "example"
        }).status_code, 422)
        self.assertEqual(self.client.post("/api/logout", headers={"Origin": "https://other.example.com"}).status_code, 403)
        self.assertEqual(self.client.post("/api/logout").status_code, 204)
        self.assertEqual(self.client.get("/api/workspace").status_code, 401)
        self.assertEqual(self.client.post("/api/login", json={
            "email": "candidate@example.com", "password": "sample passphrase"
        }).status_code, 200)

    def test_model_timeout_has_no_configured_upper_limit(self):
        provider = self.post("/providers", {"name": "Test", "url": "https://api.openai.com/v1", "key": "test-key"})
        data = {"name": "test-model", "label": "Test model", "provider": provider["id"], "timeout": "300"}
        model = self.post("/models", data)
        self.assertEqual(model["timeout"], 300)
        response = self.client.put(f"/api/models/{model['id']}", json={**data, "timeout": 1800})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["timeout"], 1800)
        self.post("/models", {**data, "timeout": 4}, 422)

    def test_asr_route_requires_consent_and_submits_only_audio(self):
        primary, _ = self.configure()
        provider = self.post("/providers", {"name": "Speech", "url": "https://api.openai.com/v1", "key": "test-key"})
        model = self.post("/models", {"name": "asr-test", "label": "ASR", "provider": provider["id"], "type": "asr"})
        scene = "/api/routes/speech_recognition"
        self.assertEqual(self.client.put(scene, json={"primary": primary["id"]}).status_code, 422)
        self.assertEqual(self.client.put("/api/routes/interview_answer", json={"primary": model["id"]}).status_code, 422)
        self.assertEqual(self.client.put(scene, json={"primary": model["id"]}).status_code, 200)
        session = self.post("/interviews", {"name": "Practice"}, 201)
        path = f"/api/interviews/{session['id']}/transcribe?language=zh"
        destination = self.client.get("/api/workspace").json()["asr"]
        self.assertEqual(destination["hosts"], ["api.openai.com"])
        headers = {"Content-Type": "audio/wav", "X-ASR-Consent": destination["token"]}
        out = BytesIO()
        with wave.open(out, "wb") as audio:
            audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            audio.writeframes(bytes(32000))

        self.assertEqual(self.client.post(path, headers={"Content-Type": "audio/wav"}, content=out.getvalue()).status_code, 409)
        self.assertEqual(self.client.post(path, headers=headers, content=b"not wav").status_code, 422)
        client_factory = httpx.Client

        def upstream(request):
            self.assertEqual(str(request.url), "https://api.openai.com/v1/audio/transcriptions")
            self.assertEqual(request.headers["Authorization"], "Bearer test-key")
            body = request.read()
            self.assertIn(b'filename="audio.wav"', body)
            self.assertIn(b"asr-test", body)
            self.assertIn(out.getvalue(), body)
            self.assertNotIn(b"Practice", body)
            return httpx.Response(200, json={"text": "转写结果"})

        with patch("interview.models.httpx.Client", side_effect=lambda **config:
                   client_factory(**config, transport=httpx.MockTransport(upstream))):
            response = self.client.post(path, headers=headers, content=out.getvalue())
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"text": "转写结果"})
        interview = self.client.get(f"/api/interviews/{session['id']}").json()
        self.assertEqual(interview["messages"], [])

    def test_dashscope_duplex_relays_interim_and_final_text(self):
        for model_name, enable_intermediate in (
            ("fun-asr-realtime", False),
            ("qwen-audio-3.1-asr-flash-streaming", False),
            ("qwen-audio-3.1-asr-flash-message", True),
        ):
            with self.subTest(model=model_name):
                self.assert_dashscope_roundtrip(model_name, enable_intermediate)

    def assert_dashscope_roundtrip(self, model_name, enable_intermediate):
        provider = self.post("/providers", {
            "name": "Speech", "url": "https://dashscope.aliyuncs.com", "key": "test-key",
        })
        model = self.post("/models", {"name": model_name, "label": "ASR", "provider": provider["id"],
                                       "type": "asr", "asr_protocol": "dashscope"})
        route = "/api/routes/speech_recognition"
        self.assertEqual(self.client.put(route, json={"primary": model["id"]}).status_code, 200)
        interview = self.post("/interviews", {"name": "Practice"}, 201)
        endpoint = f"/api/interviews/{interview['id']}/transcribe/live"
        destination = self.client.get("/api/workspace").json()["asr"]
        self.assertEqual(destination["protocol"], "dashscope")

        testcase = self

        class Upstream:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                return self

            async def __aexit__(self, *args):
                return False

            def emit(self, kind, sentence=None):
                self.queue.put_nowait(json.dumps({
                    "header": {"event": kind}, "payload": {"output": {"sentence": sentence}},
                }))

            async def recv(self):
                return await self.queue.get()

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.recv()

            async def send(self, message):
                if isinstance(message, bytes):
                    testcase.assertEqual(message, b"\x00\x01" * 1600)
                    self.emit("result-generated", {"text": "中间", "sentence_end": False})
                    return
                data = json.loads(message)
                if data["header"]["action"] == "run-task":
                    testcase.assertEqual(data["payload"]["model"], model_name)
                    parameters = data["payload"]["parameters"]
                    testcase.assertEqual(parameters["sample_rate"], 16000)
                    if enable_intermediate:
                        testcase.assertIs(parameters["intermediate_result_enabled"], True)
                    else:
                        testcase.assertNotIn("intermediate_result_enabled", parameters)
                    self.emit("task-started")
                elif data["header"]["action"] == "finish-task":
                    self.emit("result-generated", {"text": "最终结果", "sentence_end": True})
                    self.emit("task-finished")

        def connect_mock(url, **options):
            self.assertEqual(url, "wss://dashscope.aliyuncs.com/api-ws/v1/inference")
            self.assertEqual(options["additional_headers"]["Authorization"], "Bearer test-key")
            return Upstream()

        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect(endpoint, headers={"Origin": "https://unrelated.example"}):
                pass
        headers = {"Origin": "http://testserver"}
        with patch("interview.realtime_asr.connect", side_effect=connect_mock) as connect:
            with self.client.websocket_connect(endpoint, headers=headers) as socket:
                socket.send_json({"language": "zh", "consent": "not-confirmed"})
                self.assertEqual(socket.receive_json()["type"], "error")
            connect.assert_not_called()
            with self.client.websocket_connect(endpoint, headers=headers) as socket:
                socket.send_json({"language": "zh", "consent": destination["token"]})
                self.assertEqual(socket.receive_json(), {"type": "ready", "rate": 16000})
                socket.send_bytes(b"\x00\x01" * 1600)
                self.assertEqual(socket.receive_json(), {"type": "text", "text": "中间", "final": False})
                socket.send_text("finish")
                self.assertEqual(socket.receive_json(), {"type": "text", "text": "最终结果", "final": True})

    def test_dashscope_catalog_does_not_use_the_compatible_provider_listing(self):
        dashscope = self.post("/providers", {
            "name": "DashScope", "url": "https://dashscope.aliyuncs.com/compatible-mode/v1", "key": "test-key",
        })
        other = self.post("/providers", {
            "name": "Other", "url": "https://api.openai.com/v1", "key": "test-key",
        })
        with patch("interview.app.list_models") as listing:
            path = f"/api/providers/{dashscope['id']}/models?catalog=dashscope"
            response = self.client.get(path)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), {"models": [
                "qwen-audio-3.1-asr-flash-streaming", "qwen-audio-3.1-asr-flash-message", "fun-asr-realtime",
            ]})
            path = f"/api/providers/{other['id']}/models?catalog=dashscope"
            response = self.client.get(path)
            self.assertEqual(response.status_code, 422, response.text)
            self.assertIn("百炼业务空间域名", response.json()["detail"])
            listing.assert_not_called()

    def test_provider_catalog(self):
        provider = {"name": "Test", "url": "https://api.openai.com/v1", "key": "private-test-key"}
        saved = self.post("/providers", provider)
        path = f"/api/providers/{saved['id']}/models"
        other = TestClient(self.app)
        self.assertEqual(other.get(path).status_code, 401)
        self.assertEqual(register(other, "other@example.com").status_code, 201)
        self.assertEqual(other.get(path).status_code, 404)

        client_factory = httpx.Client

        def upstream(request):
            self.assertEqual(request.method, "GET")
            self.assertEqual(str(request.url), "https://api.openai.com/v1/models")
            self.assertEqual(request.headers["authorization"], "Bearer private-test-key")
            return httpx.Response(200, json={"data": [
                {"id": "model-b"}, {"id": "model-a"}, {"id": "model-b"}, {"id": ""}, {"id": 9}, None,
            ]})

        with patch("interview.models.httpx.Client", side_effect=lambda **config:
                   client_factory(**config, transport=httpx.MockTransport(upstream))):
            response = self.client.get(path)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"models": ["model-a", "model-b"]})

        def forbidden(request):
            return httpx.Response(403, text="upstream error containing private-test-key")

        with patch("interview.models.httpx.Client", side_effect=lambda **config:
                   client_factory(**config, transport=httpx.MockTransport(forbidden))):
            response = self.client.get(path)
        self.assertEqual(response.status_code, 502)
        self.assertIn("HTTP 403", response.json()["detail"])
        self.assertNotIn("private-test-key", response.text)

        response = self.client.put(f"/api/providers/{saved['id']}", json={**provider, "enabled": False})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.client.get(path).status_code, 409)

    def test_deepseek_analysis_disables_thinking_and_reports_truncation(self):
        provider = self.post("/providers", {
            "name": "DeepSeek", "url": "https://api.deepseek.com", "key": "test-key"
        })
        model = self.post("/models", {
            "name": "deepseek-flash", "label": "Flash", "provider": provider["id"]
        })
        self.assertEqual(self.client.put("/api/routes/resume_analysis", json={"primary": model["id"]}).status_code, 200)
        resume = self.post("/resumes", {"name": "Sample", "text": "Synthetic test resume"})
        path = f"/resumes/{resume['id']}/analyze"
        client_factory = httpx.Client
        replies = iter([
            {"finish_reason": "length", "message": {"content": "", "reasoning_content": "private reasoning"}},
            {"finish_reason": "stop", "message": {"content": None, "reasoning_content": "private reasoning"}},
            {"finish_reason": "stop", "message": {"content": json.dumps(RESUME_SECTIONS, ensure_ascii=False)}},
        ])

        def upstream(request):
            payload = json.loads(request.content)
            self.assertEqual(payload["thinking"], {"type": "disabled"})
            self.assertFalse(payload["stream"])
            return httpx.Response(200, json={"choices": [next(replies)]})

        with patch("interview.models.httpx.Client", side_effect=lambda **config:
                   client_factory(**config, transport=httpx.MockTransport(upstream))):
            truncated = self.post(path, code=502)
            self.assertIn("1800 Token", truncated["detail"])
            reasoning_only = self.post(path, code=502)
            self.assertIn("只返回了推理内容", reasoning_only["detail"])
            self.assertNotIn("private reasoning", reasoning_only["detail"])
            self.assertIsNone(self.client.get("/api/workspace").json()["resumes"][0]["analysis"])
            self.assertEqual(self.post(path)["analysis"], RESUME_SECTIONS)

    def test_document_ingestion(self):
        document = Document()
        document.add_paragraph("Backend experience")
        output = BytesIO()
        document.save(output)
        pdf = PdfWriter()
        page = pdf.add_blank_page(250, 100)
        font = DictionaryObject()
        font[NameObject("/Type")] = NameObject("/Font")
        font[NameObject("/Subtype")] = NameObject("/Type1")
        font[NameObject("/BaseFont")] = NameObject("/Helvetica")
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})
        })
        content = DecodedStreamObject()
        content.set_data(b"BT /F1 12 Tf 10 20 Td (Backend PDF resume) Tj ET")
        page[NameObject("/Contents")] = content
        pdf_output = BytesIO()
        pdf.write(pdf_output)
        blank = PdfWriter()
        blank.add_blank_page(100, 100)
        blank_output = BytesIO()
        blank.write(blank_output)
        for name, content, code, text in [
            ("resume.txt", "我的简历".encode(), 200, "我的简历"),
            ("resume.md", b"# Resume", 200, "# Resume"),
            ("resume.docx", output.getvalue(), 200, "Backend experience"),
            ("resume.pdf", pdf_output.getvalue(), 200, "Backend PDF resume"),
            ("empty.pdf", blank_output.getvalue(), 422, None),
            ("bad.exe", b"Invalid", 415, None),
        ]:
            with self.subTest(name=name):
                response = self.client.post("/api/extract", headers={"X-Filename": name}, content=content)
                self.assertEqual(response.status_code, code, response.text)
                if text:
                    self.assertEqual(response.json()["text"], text)


if __name__ == "__main__":
    unittest.main()
