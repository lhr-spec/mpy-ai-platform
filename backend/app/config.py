"""Environment-driven configuration for the MicroPython AI Platform."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List


ROOT_DIR = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class ProviderConfig:
    provider: str
    base_url: str
    api_key: str
    model: str
    display_name: str
    is_mock: bool = False
    default_in_price: int = 100
    default_out_price: int = 100


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _env_int(name: str, default: int) -> int:
    raw = _env(name)
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


class Settings:
    def __init__(self) -> None:
        self.refresh()

    def refresh(self) -> None:
        self.app_port: int = _env_int("APP_PORT", 8000)
        data_dir_raw = _env("DATA_DIR", str(ROOT_DIR / "data"))
        self.data_dir: Path = Path(data_dir_raw).resolve()
        self.db_path: Path = self.data_dir / "app.db"
        self.storage_dir: Path = self.data_dir / "storage"
        self.backups_dir: Path = self.data_dir / "backups"
        self.inbox_fixed_dir: Path = self.data_dir / "inbox" / "fixed"
        self.processed_fixed_dir: Path = self.data_dir / "inbox" / "processed"
        self.samples_dir: Path = ROOT_DIR / "samples"
        self.frontend_dist_dir: Path = ROOT_DIR / "frontend" / "dist"
        self.session_ttl_hours: int = max(1, _env_int("SESSION_TTL_HOURS", 12))
        self.max_upload_bytes: int = 2 * 1024 * 1024  # 2 MB
        self.tenant_default: str = "acme"

        # Cloud Embedding & Rerank (OpenAI-compatible); auto-reuses LLM1_API_KEY if unset
        llm1_key = _env("LLM1_API_KEY")
        self.embedding_base_url: str = _env("EMBEDDING_BASE_URL", "").rstrip("/")
        self.embedding_api_key: str = _env("EMBEDDING_API_KEY") or llm1_key
        self.embedding_model: str = _env("EMBEDDING_MODEL", "bge-m3") or "bge-m3"

        self.rerank_base_url: str = _env("RERANK_BASE_URL", "").rstrip("/")
        self.rerank_api_key: str = _env("RERANK_API_KEY") or llm1_key
        self.rerank_model: str = _env("RERANK_MODEL", "bge-reranker-v2-m3") or "bge-reranker-v2-m3"

    def ensure_dirs(self) -> None:
        for d in (
            self.data_dir,
            self.storage_dir,
            self.backups_dir,
            self.inbox_fixed_dir,
            self.processed_fixed_dir,
        ):
            d.mkdir(parents=True, exist_ok=True)

    def get_providers(self) -> List[ProviderConfig]:
        providers: List[ProviderConfig] = []

        # Provider 1: Primary OpenAI-compatible endpoint
        llm1_name = _env("LLM1_NAME", "primary") or "primary"
        llm1_base = _env("LLM1_BASE_URL", "").rstrip("/")
        llm1_key = _env("LLM1_API_KEY")
        llm1_model = _env("LLM1_MODEL", "chat-model-default") or "chat-model-default"
        providers.append(
            ProviderConfig(
                provider=llm1_name,
                base_url=llm1_base,
                api_key=llm1_key,
                model=llm1_model,
                display_name=f"{llm1_name.upper()} · {llm1_model}",
                is_mock=False,
                default_in_price=100,
                default_out_price=200,
            )
        )

        # Provider 2: Optional secondary OpenAI-compatible endpoint
        llm2_name = _env("LLM2_NAME", "secondary") or "secondary"
        llm2_base = _env("LLM2_BASE_URL", "").rstrip("/")
        llm2_key = _env("LLM2_API_KEY")
        llm2_model = _env("LLM2_MODEL", "chat-model-secondary") or "chat-model-secondary"
        if (llm2_name, llm2_model) != (llm1_name, llm1_model):
            providers.append(
                ProviderConfig(
                    provider=llm2_name,
                    base_url=llm2_base,
                    api_key=llm2_key,
                    model=llm2_model,
                    display_name=f"{llm2_name.upper()} · {llm2_model}",
                    is_mock=False,
                    default_in_price=50,
                    default_out_price=50,
                )
            )

        # Optional Gemini direct env key via OpenAI-compatible endpoint
        gemini_key = _env("GEMINI_API_KEY")
        gemini_model = _env("GEMINI_MODEL", "gemini-2.5-flash") or "gemini-2.5-flash"
        gemini_base = _env(
            "GEMINI_BASE_URL",
            "https://generativelanguage.googleapis.com/v1beta/openai",
        ).rstrip("/")
        if gemini_key and not any(p.provider == "gemini" for p in providers):
            providers.append(
                ProviderConfig(
                    provider="gemini",
                    base_url=gemini_base,
                    api_key=gemini_key,
                    model=gemini_model,
                    display_name=f"GEMINI · {gemini_model}",
                    is_mock=False,
                    default_in_price=150,
                    default_out_price=600,
                )
            )

        # Always-available deterministic Mock provider
        providers.append(
            ProviderConfig(
                provider="mock",
                base_url="",
                api_key="mock",
                model="mpy-template-v1",
                display_name="MOCK · mpy-template-v1 (离线确定性)",
                is_mock=True,
                default_in_price=500,
                default_out_price=1500,
            )
        )
        return providers

    def provider_map(self) -> Dict[tuple[str, str], ProviderConfig]:
        return {(p.provider, p.model): p for p in self.get_providers()}


settings = Settings()
