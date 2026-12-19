"""Unified API error model matching API_CONTRACT.md."""
from __future__ import annotations

from typing import Any, Dict, List, Optional


class AppError(Exception):
    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        errors: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.errors = errors or []

    def to_payload(self) -> Dict[str, Any]:
        detail: Dict[str, Any] = {"code": self.code, "message": self.message}
        if self.errors:
            detail["errors"] = self.errors
        return {"detail": detail}
