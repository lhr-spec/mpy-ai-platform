"""RAG file normalization, content-addressable storage, chunking, tagging, pinmap extraction, and search."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import uuid
from typing import Any, Dict, List, Optional, Tuple

import yaml

from .. import db
from ..config import settings
from ..db import tx
from .pinmap import normalize_board, normalize_pinmap
from .segment import build_fts_match_query, segment_text, segment_to_str
from .vector_rerank import (
    cosine_sim_unit,
    embed_texts,
    is_embedding_configured,
    is_rerank_configured,
    pack_vector,
    rerank_texts,
    unpack_vector,
)

ALLOWED_EXTENSIONS = {".md", ".txt", ".json"}

_FRONT_MATTER_RE = re.compile(r"^---\s*\n(.*?)\n---\s*\n", re.DOTALL)
_PINMAP_FENCE_RE = re.compile(r"```json\s+pinmap\s*\n(.*?)```", re.DOTALL | re.IGNORECASE)

TAG_RULES: List[Tuple[str, List[str]]] = [
    ("智慧农业", ["大棚", "温室", "土壤", "灌溉", "光照", "湿度", "农业", "种植", "滴灌"]),
    ("温控工艺", ["pid", "恒温", "加热", "冷链", "温湿度", "温度", "排风", "制冷", "dht22", "散热"]),
    ("工业控制", ["电机", "pwm", "继电器", "plc", "产线", "变频", "阀门", "泵", "风机", "modbus"]),
    ("低功耗传感", ["低功耗", "休眠", "电池", "唤醒", "deepsleep", "太阳能", "省电"]),
    ("高可靠异常处理", ["看门狗", "wdt", "重试", "断连", "告警", "超时", "安全关断", "故障", "crc"]),
]


def normalize_text_bytes(raw: bytes) -> Tuple[str, bytes, str, str]:
    """Strip BOM, normalize newlines to LF, compute sha256 content_hash."""
    text = raw.decode("utf-8-sig")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    data = text.encode("utf-8")
    digest = hashlib.sha256(data).hexdigest()
    return text, data, digest, f"sha256:{digest}"


def write_cas_file(digest: str, ext: str, data: bytes) -> Tuple[str, bool]:
    """Content-addressable atomic file write. Returns (storage_file, wrote_temp)."""
    settings.ensure_dirs()
    safe_ext = ext.lower() if ext.lower() in ALLOWED_EXTENSIONS else ".txt"
    storage_file = f"{digest}{safe_ext}"
    dest = settings.storage_dir / storage_file
    if dest.exists():
        return storage_file, False
    tmp = settings.storage_dir / f".tmp_{uuid.uuid4().hex}{safe_ext}"
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, dest)
    except BaseException:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
        raise
    return storage_file, True


def verify_cas_file(storage_file: str, expected_content_hash: str) -> Tuple[bool, Optional[bytes]]:
    """Read CAS file safely (prevent path traversal) and verify sha256 matches DB."""
    if "/" in storage_file or "\\" in storage_file or ".." in storage_file:
        return False, None
    path = (settings.storage_dir / storage_file).resolve()
    if path.parent != settings.storage_dir.resolve() or not path.exists():
        return False, None
    data = path.read_bytes()
    actual = "sha256:" + hashlib.sha256(data).hexdigest()
    return actual == expected_content_hash, data


def extract_metadata(text: str, ext: str) -> Dict[str, Any]:
    """Extract metadata from JSON top-level or Markdown YAML front-matter."""
    meta: Dict[str, Any] = {}
    if ext == ".json":
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                for k in ("title", "version_label", "version", "board", "firmware", "tags"):
                    if k in obj and obj[k] not in (None, ""):
                        meta[k] = obj[k]
                if "version" in meta and "version_label" not in meta:
                    meta["version_label"] = str(meta["version"])
        except Exception:
            pass
    else:
        m = _FRONT_MATTER_RE.match(text)
        if m:
            try:
                loaded = yaml.safe_load(m.group(1))
                if isinstance(loaded, dict):
                    for k in ("title", "version_label", "version", "board", "firmware", "tags"):
                        if k in loaded and loaded[k] not in (None, ""):
                            meta[k] = loaded[k]
                    if "version" in meta and "version_label" not in meta:
                        meta["version_label"] = str(meta["version"])
            except Exception:
                pass
    return meta


def extract_pinmap(text: str, ext: str, board: str = "") -> Dict[str, Any]:
    """Extract structured pinmap from JSON top-level `pinmap` or fenced ```json pinmap block."""
    if ext == ".json":
        try:
            obj = json.loads(text)
            if isinstance(obj, dict) and isinstance(obj.get("pinmap"), dict):
                return normalize_pinmap(obj["pinmap"], board)
        except Exception:
            return {}
        return {}
    m = _PINMAP_FENCE_RE.search(text)
    if not m:
        return {}
    try:
        loaded = json.loads(m.group(1))
        if isinstance(loaded, dict):
            return normalize_pinmap(loaded, board)
    except Exception:
        return {}
    return {}


def auto_tag(text: str, title: str = "") -> List[str]:
    hay = f"{title}\n{text}".lower()
    tags: List[str] = []
    for tag, keywords in TAG_RULES:
        if any(kw in hay for kw in keywords):
            tags.append(tag)
    if not tags:
        tags.append("通用嵌入式工艺")
    return tags


def parse_tags_input(raw: Optional[str]) -> List[str]:
    if not raw:
        return []
    s = raw.strip()
    if not s:
        return []
    if s.startswith("["):
        try:
            arr = json.loads(s)
            if isinstance(arr, list):
                return [str(x).strip() for x in arr if str(x).strip()]
        except Exception:
            pass
    return [p.strip() for p in re.split(r"[,，;；\s]+", s) if p.strip()]


def bump_version_label(current: str, existing: set[str]) -> str:
    """Safely increment trailing numeric segment and guarantee uniqueness against existing labels."""
    base = (current or "1.0.0").strip()
    m = re.match(r"^(.*?)(\d+)$", base)
    if m:
        prefix, num_str = m.group(1), m.group(2)
        num = int(num_str) + 1
        candidate = f"{prefix}{num}"
        while candidate in existing:
            num += 1
            candidate = f"{prefix}{num}"
        return candidate
    idx = 2
    candidate = f"{base}.v{idx}"
    while candidate in existing:
        idx += 1
        candidate = f"{base}.v{idx}"
    return candidate


def _parse_semver_tuple(label: str) -> Optional[Tuple[int, ...]]:
    cleaned = label.strip().lstrip("vV")
    cleaned = cleaned.split("-", 1)[0]
    if not cleaned:
        return None
    parts = cleaned.split(".")
    if not all(p.isdigit() for p in parts):
        return None
    return tuple(int(p) for p in parts)


def is_version_downgrade(old_label: str, new_label: str) -> bool:
    o = _parse_semver_tuple(old_label)
    n = _parse_semver_tuple(new_label)
    if o is not None and n is not None:
        max_len = max(len(o), len(n))
        o_pad = o + (0,) * (max_len - len(o))
        n_pad = n + (0,) * (max_len - len(n))
        return n_pad <= o_pad
    return False


def _flatten_json(obj: Any, prefix: str = "") -> List[str]:
    lines: List[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            key = f"{prefix}.{k}" if prefix else str(k)
            lines.extend(_flatten_json(v, key))
    elif isinstance(obj, list):
        if all(not isinstance(i, (dict, list)) for i in obj):
            lines.append(f"{prefix}: {', '.join(str(i) for i in obj)}")
        else:
            for idx, item in enumerate(obj):
                lines.extend(_flatten_json(item, f"{prefix}[{idx}]"))
    else:
        lines.append(f"{prefix}: {obj}")
    return lines


def _window_chunk(text: str, size: int = 500, overlap: int = 80) -> List[str]:
    s = text.strip()
    if not s:
        return []
    if len(s) <= size:
        return [s]
    out: List[str] = []
    start = 0
    step = max(1, size - overlap)
    while start < len(s):
        part = s[start : start + size].strip()
        if part:
            out.append(part)
        if start + size >= len(s):
            break
        start += step
    return out


def chunk_document(text: str, ext: str, title: str = "") -> List[Tuple[str, str]]:
    """Return list of (heading, chunk_content)."""
    clean_text = _FRONT_MATTER_RE.sub("", text) if ext != ".json" else text
    chunks: List[Tuple[str, str]] = []

    if ext == ".json":
        try:
            obj = json.loads(clean_text)
            flat = "\n".join(_flatten_json(obj))
        except Exception:
            flat = clean_text
        for part in _window_chunk(flat):
            chunks.append((title or "JSON", part))
        return chunks or [(title or "JSON", clean_text[:500])]

    # Markdown / TXT section splitting by '#' headings
    current_heading = title or "概述"
    buf: List[str] = []

    def _flush() -> None:
        nonlocal buf
        joined = "\n".join(buf).strip()
        buf = []
        if not joined:
            return
        for part in _window_chunk(joined):
            chunks.append((current_heading, part))

    for line in clean_text.split("\n"):
        if re.match(r"^#{1,6}\s+", line.strip()):
            _flush()
            current_heading = re.sub(r"^#{1,6}\s+", "", line.strip()).strip()
        else:
            buf.append(line)
    _flush()

    if not chunks:
        stripped = clean_text.strip() or title
        chunks.append((title or "内容", stripped[:500]))
    return chunks


def make_restricted_snippet(content: str, max_len: int = 120) -> str:
    collapsed = re.sub(r"\s+", " ", content).strip()
    if len(collapsed) <= max_len:
        return collapsed
    return collapsed[:max_len] + "…"


def index_doc_version(
    conn: sqlite3.Connection,
    doc_id: str,
    rev: int,
    text: str,
    ext: str,
    title: str,
    board: str = "",
    tags: Optional[List[str]] = None,
) -> int:
    """Chunk and index a specific doc revision into rag_chunks and rag_chunks_fts."""
    pairs = chunk_document(text, ext, title=title)
    tag_prefix = " ".join(tags or [])
    for idx, (heading, content) in enumerate(pairs):
        snippet = make_restricted_snippet(content, 120)
        tokens_str = segment_to_str(f"{title} {board} {heading} {tag_prefix} {content}")
        cur = conn.execute(
            """
            INSERT INTO rag_chunks(doc_id, rev, chunk_index, heading, content, restricted_snippet, segmented_tokens)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (doc_id, rev, idx, heading, content, snippet, tokens_str),
        )
        chunk_id = int(cur.lastrowid)
        if db.FTS5_ENABLED:
            conn.execute(
                "INSERT INTO rag_chunks_fts(rowid, chunk_id, segmented_tokens) VALUES (?, ?, ?)",
                (chunk_id, chunk_id, tokens_str),
            )
    return len(pairs)


def embed_doc_revision(conn: sqlite3.Connection, doc_id: str, rev: int) -> int:
    """Compute and store BGE-M3 dense embeddings for a doc revision OUTSIDE any outer write tx."""
    if not is_embedding_configured():
        return 0
    rows = conn.execute(
        """
        SELECT c.id, c.heading, c.content, d.title, d.board
        FROM rag_chunks c JOIN rag_docs d ON d.id = c.doc_id
        WHERE c.doc_id = ? AND c.rev = ? AND c.embedding IS NULL
        ORDER BY c.chunk_index ASC
        """,
        (doc_id, rev),
    ).fetchall()
    if not rows:
        return 0
    texts = [
        f"{r['title']} {r['board']} {r['heading']}\n{r['content']}"
        for r in rows
    ]
    vecs = embed_texts(texts)
    if not vecs or len(vecs) != len(rows):
        return 0
    with tx(conn):
        for r, vec in zip(rows, vecs):
            conn.execute(
                "UPDATE rag_chunks SET embedding = ? WHERE id = ?",
                (pack_vector(vec), int(r["id"])),
            )
    return len(rows)


def _format_citation(idx: int, r: Dict[str, Any], score: float, is_b: int) -> Dict[str, Any]:
    item: Dict[str, Any] = {
        "index": idx,
        "chunk_id": int(r["chunk_id"]),
        "doc_id": str(r["doc_id"]),
        "title": str(r["title"]),
        "scope": str(r["scope"]),
        "rev": int(r["rev"]),
        "version_label": str(r["version_label"]),
        "board": str(r["board"]),
        "firmware": str(r["firmware"]),
        "tags": _safe_json_list(r["industry_tags"]),
        "heading": str(r["heading"]),
        "score": round(max(float(score), 0.0001), 4),
        "snippet": str(r["restricted_snippet"]),
    }
    if is_b:
        item["content"] = str(r["content"])
    return item


def search_chunks_with_mode(
    conn: sqlite3.Connection,
    user: Dict[str, Any],
    query: str,
    scope: str = "all",
    board: str = "",
    k: int = 5,
) -> Tuple[List[Dict[str, Any]], str]:
    """Tenant- & owner-isolated BGE-M3 dense vector + BGE-Reranker-V2-M3 search with FTS5 fallback."""
    q_clean = (query or "").strip()
    if not q_clean:
        return [], "idle"
    is_b = 1 if user["role"] == "B" else 0
    uid = int(user["id"])
    tenant = str(user["tenant_id"])
    board_norm = normalize_board(board) if board else ""
    scope_norm = scope if scope in ("all", "fixed", "private") else "all"
    limit_k = max(1, min(int(k), 20))
    cand_limit = max(limit_k * 3, 12)

    # Fetch tenant- & role-filtered active chunks in SQL first (strict isolation!)
    visible_rows = conn.execute(
        """
        SELECT c.id AS chunk_id, c.doc_id, c.rev, c.heading, c.content, c.restricted_snippet,
               c.segmented_tokens, c.embedding,
               d.title, d.version_label, d.scope, d.board, d.firmware, d.industry_tags
        FROM rag_chunks c
        JOIN rag_docs d ON d.id = c.doc_id
        WHERE d.status = 'active'
          AND c.rev = d.current_rev
          AND (d.scope = 'fixed' OR (d.tenant_id = :tenant AND (:is_b = 1 OR d.owner_id = :uid)))
          AND (:scope = 'all' OR d.scope = :scope)
          AND (:board = '' OR d.board = :board)
        """,
        {"tenant": tenant, "is_b": is_b, "uid": uid, "scope": scope_norm, "board": board_norm},
    ).fetchall()
    if not visible_rows:
        return [], "bge-m3+reranker" if is_embedding_configured() else "fts5-bm25"

    # Lazy backfill missing BGE-M3 embeddings (e.g., seeded chunks before key was configured)
    row_dicts: List[Dict[str, Any]] = [dict(r) for r in visible_rows]
    used_vector = False
    used_rerank = False
    q_vec: Optional[List[float]] = None

    if is_embedding_configured():
        missing = [r for r in row_dicts if not r.get("embedding")]
        if missing:
            batch_texts = [
                f"{r['title']} {r['board']} {r['heading']}\n{r['content']}"
                for r in missing[:64]
            ]
            vecs = embed_texts(batch_texts)
            if vecs and len(vecs) == len(batch_texts):
                with tx(conn):
                    for r, vec in zip(missing[:64], vecs):
                        blob = pack_vector(vec)
                        r["embedding"] = blob
                        conn.execute("UPDATE rag_chunks SET embedding = ? WHERE id = ?", (blob, int(r["chunk_id"])))
        q_vecs = embed_texts([q_clean])
        if q_vecs and len(q_vecs) == 1:
            q_vec = q_vecs[0]

    # Recall Stage: BGE-M3 dense vector recall (primary when configured) + FTS5/lexical exact recall
    candidates_by_id: Dict[int, Tuple[float, Dict[str, Any]]] = {}

    if q_vec is not None:
        vec_scored: List[Tuple[float, Dict[str, Any]]] = []
        for r in row_dicts:
            blob = r.get("embedding")
            if not blob:
                continue
            sim = cosine_sim_unit(q_vec, unpack_vector(blob))
            vec_scored.append((sim, r))
        if vec_scored:
            used_vector = True
            vec_scored.sort(key=lambda x: x[0], reverse=True)
            for sim, r in vec_scored[:cand_limit]:
                candidates_by_id[int(r["chunk_id"])] = (sim, r)

    # Supplement with FTS5 (or token overlap if no FTS5) so exact pin/board tokens never miss, and serve as offline fallback
    fts_rows: List[sqlite3.Row] = []
    if db.FTS5_ENABLED:
        fts_q = build_fts_match_query(q_clean)
        if fts_q:
            try:
                fts_rows = conn.execute(
                    """
                    SELECT c.id AS chunk_id, c.doc_id, c.rev, c.heading, c.content, c.restricted_snippet,
                           d.title, d.version_label, d.scope, d.board, d.firmware, d.industry_tags,
                           ROUND(-bm25(rag_chunks_fts), 4) AS score
                    FROM rag_chunks_fts
                    JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
                    JOIN rag_docs d ON d.id = c.doc_id
                    WHERE rag_chunks_fts MATCH :q
                      AND d.status = 'active'
                      AND c.rev = d.current_rev
                      AND (d.scope = 'fixed' OR (d.tenant_id = :tenant AND (:is_b = 1 OR d.owner_id = :uid)))
                      AND (:scope = 'all' OR d.scope = :scope)
                      AND (:board = '' OR d.board = :board)
                    ORDER BY bm25(rag_chunks_fts) ASC
                    LIMIT :k
                    """,
                    {
                        "q": fts_q,
                        "tenant": tenant,
                        "is_b": is_b,
                        "uid": uid,
                        "scope": scope_norm,
                        "board": board_norm,
                        "k": cand_limit,
                    },
                ).fetchall()
            except sqlite3.OperationalError:
                fts_rows = []

    if fts_rows:
        for fr in fts_rows:
            cid = int(fr["chunk_id"])
            if cid not in candidates_by_id:
                candidates_by_id[cid] = (float(fr["score"] or 0.0), dict(fr))
    elif not used_vector:
        q_tokens = set(segment_text(q_clean))
        if q_tokens:
            for r in row_dicts:
                toks = set((r.get("segmented_tokens") or "").split())
                overlap = len(q_tokens & toks)
                if overlap > 0:
                    candidates_by_id[int(r["chunk_id"])] = (round(overlap / len(q_tokens) * 10, 4), r)

    cand_list = sorted(candidates_by_id.values(), key=lambda x: x[0], reverse=True)[:cand_limit]
    if not cand_list:
        mode = "bge-m3+reranker" if used_vector else "fts5-bm25"
        return [], mode

    # Rerank Stage: BGE-Reranker-V2-M3 cross-encoder precision reranking
    if is_rerank_configured():
        rerank_inputs = [
            f"{r['title']} ({r['board'] or '通用'} · {r['heading']})\n{r['content']}"
            for _, r in cand_list
        ]
        ranked = rerank_texts(q_clean, rerank_inputs, top_n=limit_k)
        if ranked:
            used_rerank = True
            citations = [
                _format_citation(idx, cand_list[orig_i][1], score, is_b)
                for idx, (orig_i, score) in enumerate(ranked, start=1)
            ]
            mode = "bge-m3+reranker" if used_vector else "fts5+reranker"
            return citations, mode

    citations = [
        _format_citation(idx, r, sc, is_b)
        for idx, (sc, r) in enumerate(cand_list[:limit_k], start=1)
    ]
    mode = "bge-m3" if used_vector else "fts5-bm25"
    return citations, mode


def search_chunks(
    conn: sqlite3.Connection,
    user: Dict[str, Any],
    query: str,
    scope: str = "all",
    board: str = "",
    k: int = 5,
) -> List[Dict[str, Any]]:
    citations, _ = search_chunks_with_mode(conn, user, query, scope=scope, board=board, k=k)
    return citations


def _safe_json_list(raw: str) -> List[str]:
    try:
        arr = json.loads(raw or "[]")
        return [str(x) for x in arr] if isinstance(arr, list) else []
    except Exception:
        return []
