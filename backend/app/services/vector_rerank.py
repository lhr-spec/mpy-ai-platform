"""Cloud BGE-M3 dense embedding + BGE-Reranker-V2-M3 rerank client (zero extra dependencies)."""
from __future__ import annotations

import math
import struct
from typing import Any, List, Optional, Sequence, Tuple

import httpx

from ..config import settings

_working_embed_model: Optional[str] = None
_working_rerank_model: Optional[str] = None
_working_rerank_field: Optional[str] = None


def is_embedding_configured() -> bool:
    return bool(settings.embedding_api_key and settings.embedding_base_url)


def is_rerank_configured() -> bool:
    return bool(settings.rerank_api_key and settings.rerank_base_url)


def pack_vector(vec: Sequence[float]) -> bytes:
    """L2-normalize and pack float32 vector into compact SQLite BLOB."""
    norm = math.sqrt(sum(x * x for x in vec))
    if norm > 0:
        unit = [x / norm for x in vec]
    else:
        unit = list(vec)
    return struct.pack(f"<{len(unit)}f", *unit)


def unpack_vector(blob: bytes) -> Tuple[float, ...]:
    if not blob or len(blob) % 4 != 0:
        return ()
    n = len(blob) // 4
    return struct.unpack(f"<{n}f", blob)


def cosine_sim_unit(a: Sequence[float], b: Sequence[float]) -> float:
    """Dot product of two L2-normalized vectors."""
    if not a or len(a) != len(b):
        return 0.0
    return sum(x * y for x, y in zip(a, b))


def _normalize_vec(vec: Sequence[float]) -> List[float]:
    norm = math.sqrt(sum(x * x for x in vec))
    if norm > 0:
        return [x / norm for x in vec]
    return list(vec)


def _model_candidates(primary: str, alt: str) -> List[str]:
    out = [primary]
    if alt and alt != primary:
        out.append(alt)
    if primary.upper() not in out:
        out.append(primary.upper())
    if primary.lower() not in out:
        out.append(primary.lower())
    return out


def embed_texts(texts: List[str], timeout: float = 15.0) -> Optional[List[List[float]]]:
    """Call OpenAI/ModelArts /v1/embeddings (BGE-M3). Returns normalized vectors or None on failure."""
    global _working_embed_model
    if not texts or not is_embedding_configured():
        return None

    url = f"{settings.embedding_base_url}/embeddings"
    headers = {
        "Authorization": f"Bearer {settings.embedding_api_key}",
        "Content-Type": "application/json",
    }
    models_to_try = (
        [_working_embed_model]
        if _working_embed_model
        else _model_candidates(settings.embedding_model, "BGE-M3")
    )

    cleaned = [t[:2000] if t else " " for t in texts]
    try:
        with httpx.Client(timeout=timeout) as client:
            for m in models_to_try:
                resp = client.post(url, headers=headers, json={"model": m, "input": cleaned})
                if resp.status_code in (400, 404, 422) and len(models_to_try) > 1:
                    continue
                resp.raise_for_status()
                body = resp.json()
                data = body.get("data")
                if not isinstance(data, list) or len(data) != len(cleaned):
                    return None
                data_sorted = sorted(data, key=lambda item: int(item.get("index", 0)))
                vecs = [_normalize_vec(item["embedding"]) for item in data_sorted]
                _working_embed_model = m
                return vecs
    except Exception:
        return None
    return None


def _parse_rerank_response(body: Any, n_docs: int) -> Optional[List[Tuple[int, float]]]:
    items: Optional[List[Any]] = None
    if isinstance(body, list):
        items = body
    elif isinstance(body, dict):
        for key in ("results", "data", "output"):
            val = body.get(key)
            if isinstance(val, list):
                items = val
                break
            if isinstance(val, dict) and isinstance(val.get("results"), list):
                items = val["results"]
                break
    if not items:
        return None

    ranked: List[Tuple[int, float]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        idx = entry.get("index")
        sc = entry.get("relevance_score", entry.get("score"))
        if isinstance(idx, int) and 0 <= idx < n_docs and isinstance(sc, (int, float)):
            ranked.append((idx, float(sc)))
    if not ranked:
        return None
    ranked.sort(key=lambda x: x[1], reverse=True)
    return ranked


def rerank_texts(
    query: str,
    texts: List[str],
    top_n: int = 5,
    timeout: float = 15.0,
) -> Optional[List[Tuple[int, float]]]:
    """Call ModelArts /v1/rerank (BGE-Reranker-V2-M3). Auto-handles `texts` vs `documents` schema."""
    global _working_rerank_model, _working_rerank_field
    if not query.strip() or not texts or not is_rerank_configured():
        return None

    url = f"{settings.rerank_base_url}/rerank"
    headers = {
        "Authorization": f"Bearer {settings.rerank_api_key}",
        "Content-Type": "application/json",
    }
    models_to_try = (
        [_working_rerank_model]
        if _working_rerank_model
        else _model_candidates(settings.rerank_model, "BGE-Reranker-V2-M3")
    )
    fields_to_try = [_working_rerank_field] if _working_rerank_field else ["texts", "documents"]
    clipped = [t[:1500] if t else " " for t in texts]

    try:
        with httpx.Client(timeout=timeout) as client:
            for m in models_to_try:
                for field in fields_to_try:
                    payload = {"model": m, "query": query.strip(), field: clipped}
                    if field == "documents":
                        payload["top_n"] = min(top_n, len(clipped))
                    resp = client.post(url, headers=headers, json=payload)
                    if resp.status_code in (400, 404, 422):
                        continue
                    resp.raise_for_status()
                    ranked = _parse_rerank_response(resp.json(), len(clipped))
                    if ranked:
                        _working_rerank_model = m
                        _working_rerank_field = field
                        return ranked[:top_n]
    except Exception:
        return None
    return None
