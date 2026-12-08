import json
import logging
import re
from urllib.parse import urlsplit

import httpx
from cryptography.fernet import InvalidToken
from fastapi import HTTPException

from .models import ModelFailure, endpoint


log = logging.getLogger(__name__)
DEEPSEEK_HOST = "api.deepseek.com"
FOLLOWUP = re.compile(
    r"^(?:请)?(?:继续|详细|展开|再|具体)"
    r"(?:(?:说|讲)(?:一下|说|讲)?|介绍(?:一下)?|展开(?:一下)?|聊(?:一下)?|解释(?:一下)?|一点|一下)?"
    r"[。！？!?]?$"
)
CODING = re.compile(
    r"(?:手撕|写(?:一个|个|出|一段)|实现(?:一个|一下|下)|编程题|力扣|leetcode|"
    r"(?:写|修复|实现|调试).{0,10}(?:代码|函数|查询)|\b(?:write|implement|debug|fix)"
    r"\b.{0,35}\b(?:code|function|class|query|algorithm|cache)\b)",
    re.I,
)
PERSONAL = re.compile(
    r"(?:你|您|你们|您们).{0,8}(?:项目|经历|团队|公司|负责|做过|写过|实现过|怎么做的|如何做的|当时)|"
    r"(?:自我介绍|项目经历|工作经历|简历|职业规划|离职原因|为什么选择我们|"
    r"你做过|你负责|你的项目|你们团队|你当时|\byour (?:project|team|experience)\b)", re.I,
)
KNOWLEDGE = re.compile(
    r"(?:区别|不同|差异|是什么|原理|机制|架构|优缺点|适用场景|对比|关系|"
    r"为什么|如何理解|怎么工作|工作流程|实现方式|演进|特点|作用|介绍|"
    r"如何设计|怎么设计|最佳实践|性能|安全|一致性|事务|索引|缓存|算法|函数|SQL|正则|"
    r"\b(?:difference|compare|versus|vs\.?|what (?:is|are)|how does|pros and cons|explain)\b)",
    re.I,
)
KNOWLEDGE_LIST = re.compile(
    r"(?:哪些|几[个类种项]|什么)(?:常见的?|主要的?|核心的?|关键的?|基本的?)*"
    r"(?:模块|组件|层次|部分|环节|步骤|能力|特性|要素|接口|概念)|"
    r"(?:模块|组件|部分|步骤|能力|特性|接口)(?:主要|具体)?有哪些|"
    r"\b(?:what|which) (?:main |core |key )?(?:modules|components|layers|steps|capabilities|features|interfaces)\b",
    re.I,
)


def is_followup(text):
    return bool(FOLLOWUP.fullmatch(str(text or "").strip()))


def detect_intent(text, previous=""):
    text = str(text or "").strip()
    combined = f"{previous} {text}".strip() if previous and is_followup(text) else text
    if PERSONAL.search(combined):
        return "project"
    if CODING.search(combined):
        return "coding"
    if KNOWLEDGE.search(combined) or KNOWLEDGE_LIST.search(combined):
        return "knowledge"
    return "general"


def search_query(text, previous=""):
    query = str(text or "").strip()
    if previous and is_followup(query):
        query = f"{previous} {query}"
    query = re.sub(r"^(?:请|麻烦|想问一下|问一下)[，,\s]*", "", query)
    return query[:240]


def _url(value):
    try:
        parsed = urlsplit(str(value or ""))
    except ValueError:
        return ""
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return ""
    return parsed._replace(fragment="").geturl()


def _text(value, limit):
    return value.strip()[:limit] if isinstance(value, str) else ""


def _json(response, limit=2 * 1024 * 1024):
    raw = bytearray()
    for chunk in response.iter_bytes():
        raw.extend(chunk)
        if len(raw) > limit:
            raise ModelFailure("搜索供应商响应过大")
    return json.loads(raw)


def _results(items, title, content):
    found = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        url = _url(item.get("url"))
        if not url:
            continue
        body = _text(item.get(content) or item.get("snippet") or item.get("description"), 1600)
        found.append({
            "title": _text(item.get(title), 240) or url,
            "url": url,
            "content": body,
        })
        if len(found) >= 6:
            break
    return found


def _request(cipher, model, provider, query):
    protocol = model.get("search_protocol", "tavily")
    url = endpoint(provider["url"]).rstrip("/")
    key = cipher.decrypt(provider["key"].encode()).decode()
    host = urlsplit(url).hostname
    required_host = {"deepseek": DEEPSEEK_HOST, "tavily": "api.tavily.com", "brave": "api.search.brave.com"}.get(protocol)
    if required_host and host != required_host:
        raise ModelFailure("搜索协议与供应商地址不匹配")
    with httpx.Client(timeout=min(model["timeout"], 6), follow_redirects=False, trust_env=False) as client:
        if protocol == "deepseek":
            method, path = "POST", "/v1/tools/search"
            url = f"https://{DEEPSEEK_HOST}"
            options = dict(
                headers={"Authorization": f"Bearer {key}"},
                json={"query": query[:128].rstrip(), "count": 6},
            )
        elif protocol == "tavily":
            method, path = "POST", "/search"
            options = dict(
                headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                json={
                    "query": query, "max_results": 6, "search_depth": "basic",
                    "include_answer": True, "include_raw_content": False,
                },
            )
        elif protocol == "brave":
            method, path = "GET", "/web/search"
            if not urlsplit(url).path:
                url += "/res/v1"
            options = dict(
                headers={"Accept": "application/json", "X-Subscription-Token": key},
                params={"q": query, "count": 6, "extra_snippets": "true", "safesearch": "moderate"},
            )
        elif protocol == "searxng":
            headers = {"Accept": "application/json"}
            if key:
                headers["Authorization"] = f"Bearer {key}"
            method, path = "GET", "/search"
            options = dict(
                headers=headers, params={"q": query, "format": "json", "safesearch": 1},
            )
        else:
            raise ModelFailure("不支持的搜索协议")
        with client.stream(method, url if url.endswith(path) else url + path, **options) as response:
            response.raise_for_status()
            payload = _json(response)
    if protocol == "brave":
        web = payload.get("web") if isinstance(payload, dict) else {}
        results = _results(web.get("results") if isinstance(web, dict) else [], "title", "description")
    else:
        content = "summary" if protocol == "deepseek" else "content"
        results = _results(payload.get("results") if isinstance(payload, dict) else [], "title", content)
    answer = _text(payload.get("answer"), 1800) if protocol == "tavily" and isinstance(payload, dict) else ""
    if not results and not answer:
        raise ModelFailure("搜索供应商没有返回可用结果")
    return {"answer": answer, "results": results}


def search(cipher, candidates, query):
    error = ModelFailure("没有可用的全网搜索模型")
    for model, provider in candidates:
        try:
            return _request(cipher, model, provider, query)
        except httpx.HTTPStatusError as exc:
            error = ModelFailure(f"搜索供应商返回 HTTP {exc.response.status_code}")
        except (HTTPException, httpx.HTTPError, InvalidToken, ValueError, TypeError, AttributeError, KeyError, RecursionError):
            error = ModelFailure("无法连接搜索供应商或读取响应")
        except ModelFailure as exc:
            error = exc
        log.warning("Search provider failed (model=%s)", model["id"])
    raise error from None
