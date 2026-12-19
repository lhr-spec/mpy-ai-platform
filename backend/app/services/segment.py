"""Chinese/ASCII hybrid tokenizer for SQLite FTS5 safe BM25 search."""
from __future__ import annotations

import re
from typing import List

_ASCII_RE = re.compile(r"[A-Za-z0-9]+")
_HYPHEN_BOARD_RE = re.compile(r"[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]+")


def segment_text(text: str) -> List[str]:
    """Produce ASCII tokens, joined hyphenated hardware IDs, and Chinese bigrams."""
    if not text:
        return []
    tokens: List[str] = []

    # Joined tokens for hyphenated/underscored hardware identifiers (e.g., ESP32-S3 -> esp32s3)
    for m in _HYPHEN_BOARD_RE.finditer(text):
        joined = re.sub(r"[-_]", "", m.group(0)).lower()
        if joined:
            tokens.append(joined)

    # Individual ASCII alphanumeric tokens
    for m in _ASCII_RE.finditer(text):
        tokens.append(m.group(0).lower())

    # Chinese runs: bigram for length >= 2, unigram only for isolated single char
    for m in _CJK_RE.finditer(text):
        run = m.group(0)
        if len(run) == 1:
            tokens.append(run)
        else:
            for i in range(len(run) - 1):
                tokens.append(run[i : i + 2])

    return tokens


def segment_to_str(text: str) -> str:
    return " ".join(segment_text(text))


def build_fts_match_query(query: str) -> str:
    """Escape every token in double quotes and join with OR so FTS5 never chokes on hyphens/operators."""
    seen = set()
    parts: List[str] = []
    for tok in segment_text(query):
        if tok not in seen:
            seen.add(tok)
            escaped = tok.replace('"', '""')
            parts.append(f'"{escaped}"')
    return " OR ".join(parts)
