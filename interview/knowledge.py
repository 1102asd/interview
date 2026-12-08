import json
import re
from functools import lru_cache
from pathlib import Path


DATA_PATH = Path(__file__).with_name("data") / "interview_bank.json"
EXPERIENCES_PATH = Path(__file__).with_name("data") / "offerseed_experiences.json"
ASCII_WORD = re.compile(r"[a-z][a-z0-9+#._-]*")
CHINESE_RUN = re.compile(r"[\u4e00-\u9fff]+")
STOP = {
    "一下", "一个", "一些", "什么", "怎么", "如何", "为什么", "哪些", "哪个",
    "可以", "需要", "主要", "区别", "比较", "介绍", "说明", "详细", "具体",
    "问题", "方面", "情况", "时候", "如果", "以及", "还是", "这个", "那个",
}


@lru_cache(maxsize=1)
def load_bank():
    with DATA_PATH.open(encoding="utf-8") as file:
        payload = json.load(file)
    items = payload["items"]
    ids = [item["id"] for item in items]
    if len(ids) != len(set(ids)):
        raise ValueError("面试题库存在重复 ID")
    return payload


@lru_cache(maxsize=1)
def load_experiences():
    with EXPERIENCES_PATH.open(encoding="utf-8") as file:
        payload = json.load(file)
    ids = [item["id"] for item in payload["experiences"]]
    if len(ids) != len(set(ids)):
        raise ValueError("面经合集存在重复 ID")
    return payload


def tokens(text):
    value = str(text or "").lower()
    found = set(ASCII_WORD.findall(value))
    for run in CHINESE_RUN.findall(value):
        for size in (2, 3):
            for index in range(len(run) - size + 1):
                token = run[index:index + size]
                if token not in STOP:
                    found.add(token)
    return found


def search_text(item):
    repeated = [
        item["question"], item["question"],
        " ".join(item["tags"]), " ".join(item["tags"]),
        item["category"], item["role"], item["answer"],
        " ".join(item.get("followups", [])),
    ]
    return " ".join(repeated)


def seed(db):
    items = load_bank()["items"]
    for item in items:
        encoded = json.dumps(item, ensure_ascii=False, sort_keys=True)
        db.execute(
            """INSERT INTO interview_bank(id, category, role, question, data, search_text)
               VALUES (?,?,?,?,?,?)
               ON CONFLICT(id) DO UPDATE SET
                 category=excluded.category, role=excluded.role,
                 question=excluded.question, data=excluded.data,
                 search_text=excluded.search_text""",
            (item["id"], item["category"], item["role"], item["question"], encoded, search_text(item)),
        )


def seed_experiences(db):
    for experience in load_experiences()["experiences"]:
        encoded = json.dumps(experience, ensure_ascii=False, sort_keys=True)
        searchable = " ".join([
            experience["title"], experience["company"], experience["position"],
            experience["category"], " ".join(experience["summary"]),
            " ".join(question["question"] for question in experience["questions"]),
        ])
        db.execute(
            """INSERT INTO interview_experiences(id, company, category, date, title, data, search_text)
               VALUES (?,?,?,?,?,?,?)
               ON CONFLICT(id) DO UPDATE SET
                 company=excluded.company, category=excluded.category, date=excluded.date,
                 title=excluded.title, data=excluded.data, search_text=excluded.search_text""",
            (experience["id"], experience["company"], experience["category"], experience["date"],
             experience["title"], encoded, searchable),
        )


def decode(row):
    return json.loads(row["data"])


def score(item, query, context=""):
    query_tokens = tokens(query)
    if not query_tokens:
        return 0.0
    question = tokens(item["question"])
    tags = tokens(" ".join(item["tags"]))
    metadata = tokens(f"{item['category']} {item['role']}")
    detail = tokens(" ".join([item["answer"], *item.get("followups", [])]))
    direct = sum(max(
        4 if token in tags else 0,
        3 if token in question else 0,
        2 if token in metadata else 0,
        1 if token in detail else 0,
    ) for token in query_tokens)
    lowered = str(query).lower()
    direct += 2 * sum(1 for tag in item["tags"] if tag.lower() in lowered)
    context_tokens = tokens(context)
    supporting = sum(1 for token in context_tokens if token in question or token in tags or token in detail)
    return direct + min(supporting, 8) * 0.35


def search(db, query, context="", limit=4):
    query = str(query or "").strip()
    if not query:
        return []
    ranked = []
    for row in db.execute("SELECT * FROM interview_bank"):
        item = decode(row)
        value = score(item, query, context)
        if value >= 3.5:
            ranked.append((value, item))
    ranked.sort(key=lambda pair: (-pair[0], pair[1]["question"]))
    if not ranked:
        return []
    floor = max(3.5, ranked[0][0] * 0.62)
    return [item for value, item in ranked if value >= floor][:max(1, min(limit, 8))]


def browse(db, query="", category="", limit=100):
    query = str(query or "").strip()
    category = str(category or "").strip()
    rows = db.execute("SELECT * FROM interview_bank ORDER BY category, question").fetchall()
    items = [decode(row) for row in rows if not category or row["category"] == category]
    if query:
        ranked = [(score(item, query), item) for item in items]
        ranked.sort(key=lambda pair: (-pair[0], pair[1]["question"]))
        floor = max(1, ranked[0][0] * 0.68) if ranked else 0
        items = [item for value, item in ranked if value >= floor]
    return items[:max(1, min(limit, 100))]


def question_item(experience, question):
    return {
        "question": question["question"],
        "tags": [experience["category"], experience["company"], experience["position"], question["tag"]],
        "category": "真实面经",
        "role": experience["position"],
        "answer": " ".join(question["answers"]),
        "followups": [],
    }


def rank_experiences(experiences, query="", context="", limit=100):
    query = str(query or "").strip()
    ranked = []
    for experience in experiences:
        matches = []
        for question in experience["questions"]:
            value = score(question_item(experience, question), query, context)
            if value >= 3.5:
                matches.append((value, question))
        matches.sort(key=lambda pair: (-pair[0], pair[1]["question"]))
        best = matches[0][0] if matches else 0
        if not query or best:
            ranked.append((best, {
                **{key: value for key, value in experience.items() if key != "questions"},
                "questions": experience["questions"] if not query else [question for _, question in matches[:3]],
            }))
    ranked.sort(key=lambda pair: (-pair[0], pair[1]["date"], pair[1]["title"]))
    if query and ranked:
        floor = max(0.1, ranked[0][0] * 0.5)
        ranked = [pair for pair in ranked if pair[0] >= floor]
    return [experience for _, experience in ranked[:max(1, min(limit, 100))]]


def browse_experiences(db, query="", category="", limit=100):
    category = str(category or "").strip()
    experiences = []
    for row in db.execute("SELECT * FROM interview_experiences ORDER BY date DESC, title"):
        experience = decode(row)
        if not category or experience["category"] == category:
            experiences.append(experience)
    return rank_experiences(experiences, query, limit=limit)


def search_experiences(db, query, context="", limit=3):
    query = str(query or "").strip()
    if not query or "自我介绍" in query or re.fullmatch(
        r"(?:请)?(?:详细|展开)(?:说|讲)(?:一下|说|讲)?[。！!？?]?", query
    ) or re.fullmatch(r"继续[。！!？?]?", query):
        return []
    experiences = [decode(row) for row in db.execute("SELECT * FROM interview_experiences")]
    return rank_experiences(experiences, query, context, limit=limit)


def summary(db):
    rows = db.execute(
        "SELECT category, COUNT(*) AS total FROM interview_bank GROUP BY category ORDER BY category"
    ).fetchall()
    return {
        "total": sum(row["total"] for row in rows),
        "categories": [row["category"] for row in rows],
    }


def experience_summary(db):
    rows = db.execute(
        "SELECT category, COUNT(*) AS total FROM interview_experiences GROUP BY category ORDER BY category"
    ).fetchall()
    companies = [row["company"] for row in db.execute(
        "SELECT DISTINCT company FROM interview_experiences ORDER BY company"
    )]
    return {
        "total": sum(row["total"] for row in rows),
        "questions": sum(
            len(json.loads(row["data"])["questions"])
            for row in db.execute("SELECT data FROM interview_experiences")
        ),
        "categories": [row["category"] for row in rows],
        "companies": companies,
    }

