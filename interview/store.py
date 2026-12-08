import hashlib
import json
import os
import secrets
import sqlite3
from contextlib import contextmanager
from pathlib import Path

from cryptography.fernet import Fernet
from fastapi import HTTPException


class Store:
    def __init__(self, directory):
        self.directory = Path(directory)

    def initialize(self):
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL,
                    password TEXT NOT NULL, profile TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id),
                    expires INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS items (
                    id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id),
                    kind TEXT NOT NULL, data TEXT NOT NULL,
                    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
                );
                CREATE INDEX IF NOT EXISTS owner_items ON items(owner, kind, created);
                CREATE TABLE IF NOT EXISTS routes (
                    owner INTEGER NOT NULL REFERENCES users(id), scene TEXT NOT NULL,
                    data TEXT NOT NULL, PRIMARY KEY(owner, scene)
                );
                CREATE TABLE IF NOT EXISTS interview_bank (
                    id TEXT PRIMARY KEY, category TEXT NOT NULL, role TEXT NOT NULL,
                    question TEXT NOT NULL, data TEXT NOT NULL, search_text TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS bank_category ON interview_bank(category, question);
                CREATE TABLE IF NOT EXISTS interview_experiences (
                    id TEXT PRIMARY KEY, company TEXT NOT NULL, category TEXT NOT NULL,
                    date TEXT NOT NULL, title TEXT NOT NULL, data TEXT NOT NULL, search_text TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS experience_category ON interview_experiences(category, date);
            """)
        key = os.environ.get("INTERVIEW_SECRET_KEY")
        if not key:
            path = self.directory / "secret.key"
            try:
                with path.open("rb") as file:
                    key = file.read()
            except FileNotFoundError:
                generated = Fernet.generate_key()
                temporary = self.directory / (secrets.token_hex(12) + ".tmp")
                try:
                    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
                        file.write(generated)
                    try:
                        os.link(temporary, path)
                    except FileExistsError:
                        pass
                    key = path.read_bytes()
                finally:
                    temporary.unlink(missing_ok=True)
        self.cipher = Fernet(key)

    @contextmanager
    def connect(self, write=False):
        db = sqlite3.connect(self.directory / "interview.sqlite3")
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        try:
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
        finally:
            db.close()

    @staticmethod
    def encode(row):
        return {"id": row["id"], "created": row["created"], **json.loads(row["data"])}

    @staticmethod
    def item(db, owner, kind, item_id):
        row = db.execute(
            "SELECT * FROM items WHERE id=? AND owner=? AND kind=?", (item_id, owner, kind)
        ).fetchone()
        if not row:
            raise HTTPException(404, "记录不存在")
        return Store.encode(row)

    @staticmethod
    def items(db, owner, kind):
        return [
            Store.encode(row) for row in db.execute(
                "SELECT * FROM items WHERE owner=? AND kind=? ORDER BY created DESC, rowid DESC", (owner, kind)
            )
        ]

    @staticmethod
    def insert(db, owner, kind, data):
        item_id = secrets.token_hex(12)
        db.execute("INSERT INTO items(id,owner,kind,data) VALUES (?,?,?,?)", (item_id, owner, kind, json.dumps(data)))
        return Store.item(db, owner, kind, item_id)

    @staticmethod
    def update(db, owner, kind, item_id, data):
        Store.item(db, owner, kind, item_id)
        db.execute("UPDATE items SET data=? WHERE id=? AND owner=? AND kind=?", (json.dumps(data), item_id, owner, kind))
        return Store.item(db, owner, kind, item_id)


def password_hash(password, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1)
    return f"{salt}:{digest.hex()}"


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()
