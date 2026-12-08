import asyncio
import json
import re
from urllib.parse import urlsplit
from uuid import uuid4

from cryptography.fernet import InvalidToken
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus, WebSocketException

from .models import ModelFailure, endpoint


DASHSCOPE_STREAMING_MODEL = "qwen-audio-3.1-asr-flash-streaming"
DASHSCOPE_MESSAGE_MODEL = "qwen-audio-3.1-asr-flash-message"
DASHSCOPE_FUN_MODEL = "fun-asr-realtime"
DASHSCOPE_ASR_MODELS = (DASHSCOPE_STREAMING_MODEL, DASHSCOPE_MESSAGE_MODEL, DASHSCOPE_FUN_MODEL)


def supports_dashscope_model(name):
    return name in DASHSCOPE_ASR_MODELS or name.startswith(f"{DASHSCOPE_FUN_MODEL}-")


def dashscope_socket(base_url):
    host = urlsplit(endpoint(base_url)).hostname
    if host not in {"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"} and not re.fullmatch(
        r"[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com", host
    ):
        raise ModelFailure("百炼实时 ASR 需要使用百炼业务空间域名")
    return f"wss://{host}/api-ws/v1/inference"


async def bridge(browser, cipher, model, provider, language):
    upstream_url = dashscope_socket(provider["url"])
    task_id = str(uuid4())

    def command(action, payload):
        return json.dumps({"header": {"action": action, "task_id": task_id, "streaming": "duplex"}, "payload": payload})

    rate = 16000
    parameters = {"format": "pcm", "sample_rate": rate, "language_hints": [language], "heartbeat": True}
    if model["name"] == DASHSCOPE_MESSAGE_MODEL:
        parameters["intermediate_result_enabled"] = True
    try:
        key = cipher.decrypt(provider["key"].encode()).decode()
        async with connect(upstream_url, additional_headers={"Authorization": f"Bearer {key}"},
                           open_timeout=min(20, model["timeout"]), close_timeout=2, proxy=None,
                           max_size=256 * 1024, max_queue=8) as upstream:
            await upstream.send(command("run-task", {
                "task_group": "audio", "task": "asr", "function": "recognition",
                "model": model["name"], "input": {},
                "parameters": parameters,
            }))
            first = json.loads(await asyncio.wait_for(upstream.recv(), timeout=min(20, model["timeout"])))
            if first.get("header", {}).get("event") != "task-started":
                raise ModelFailure("百炼未启动识别任务，请检查模型、地域和权限")
            await browser.send_json({"type": "ready", "rate": rate})

            async def send_audio():
                while True:
                    message = await browser.receive()
                    if message["type"] == "websocket.disconnect":
                        return False
                    if message.get("text") == "finish":
                        await upstream.send(command("finish-task", {"input": {}}))
                        return True
                    data = message.get("bytes")
                    if not data or len(data) % 2 or len(data) > rate * 2:
                        raise ModelFailure("实时转写收到无效音频帧")
                    await upstream.send(data)

            async def receive_results():
                async for message in upstream:
                    event = json.loads(message)
                    kind = event.get("header", {}).get("event")
                    if kind == "task-failed":
                        raise ModelFailure("百炼实时转写失败，请检查模型和配额")
                    if kind == "task-finished":
                        return
                    if kind != "result-generated":
                        continue
                    sentence = event.get("payload", {}).get("output", {}).get("sentence", {})
                    text = sentence.get("text")
                    if isinstance(text, str) and not sentence.get("heartbeat"):
                        end = sentence.get("sentence_end")
                        end_time = sentence.get("end_time")
                        final = end is True or (end is None and type(end_time) is int and end_time >= 0)
                        await browser.send_json({"type": "text", "text": text[:6000], "final": final})
                raise ModelFailure("百炼实时转写连接已中断")

            sender = asyncio.create_task(send_audio())
            receiver = asyncio.create_task(receive_results())
            try:
                ready, _ = await asyncio.wait((sender, receiver), return_when=asyncio.FIRST_COMPLETED)
                if sender in ready and sender.result():
                    await asyncio.wait_for(receiver, timeout=10)
                elif receiver in ready:
                    receiver.result()
            finally:
                for task in (sender, receiver):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(sender, receiver, return_exceptions=True)
    except InvalidStatus as exc:
        raise ModelFailure(f"百炼实时转写握手失败（HTTP {exc.response.status_code}）") from None
    except (WebSocketException, OSError, TimeoutError, ValueError, AttributeError, InvalidToken):
        raise ModelFailure("无法连接百炼实时转写接口，或等待响应超时") from None
