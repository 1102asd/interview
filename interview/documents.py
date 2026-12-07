from io import BytesIO
from zipfile import ZipFile

from docx import Document
from fastapi import HTTPException
from pypdf import PdfReader


MAX_DOCUMENT_SIZE = 5 * 1024 * 1024
MAX_TEXT = 30000


def extract(filename, payload):
    suffix = filename.lower().rsplit(".", 1)[-1]
    if suffix not in {"pdf", "docx", "txt", "md", "markdown"}:
        raise HTTPException(415, "仅支持 PDF、DOCX、TXT 和 Markdown")
    if not payload or len(payload) > MAX_DOCUMENT_SIZE:
        raise HTTPException(413, "文件为空或超过 5 MB")
    try:
        stream = BytesIO(payload)
        if suffix == "pdf":
            pdf = PdfReader(stream)
            if pdf.is_encrypted or len(pdf.pages) > 50:
                raise HTTPException(422, "不支持加密或超过 50 页的 PDF")
            parts = []
            size = 0
            for page in pdf.pages:
                part = page.extract_text() or ""
                parts.append(part)
                size += len(part) + 1
                if size > MAX_TEXT + 1:
                    break
            text = "\n".join(parts)
        elif suffix == "docx":
            with ZipFile(stream) as archive:
                if sum(item.file_size for item in archive.infolist()) > 20 * 1024 * 1024:
                    raise HTTPException(422, "DOCX 解压后的内容过大")
            document = Document(stream)
            parts = [p.text for p in document.paragraphs]
            parts.extend(" | ".join(cell.text for cell in row.cells) for table in document.tables for row in table.rows)
            text = "\n".join(parts)
        else:
            try:
                text = payload.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = payload.decode("gb18030")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(422, "无法读取文件，请检查格式或粘贴原文") from None
    text = text.strip()
    if not text:
        raise HTTPException(422, "未提取到文字；扫描版 PDF 暂不支持，请粘贴原文")
    if len(text) > MAX_TEXT:
        raise HTTPException(422, "简历文本超过 30,000 字，请精简后上传")
    return text
