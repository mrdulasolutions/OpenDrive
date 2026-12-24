from __future__ import annotations

from typing import Any, Dict, Optional


class OpenDriveError(Exception):
    def __init__(
        self,
        message: str,
        status: int = 0,
        code: str = "api_error",
        payload: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.payload = payload or {}


class StaleVersionError(OpenDriveError):
    """Raised when an optimistic-concurrency edit collides with a newer revision."""

    @property
    def current_revision(self) -> Optional[int]:
        v = self.payload.get("current_revision")
        return int(v) if v is not None else None

    @property
    def conflict_document_id(self) -> Optional[str]:
        v = self.payload.get("conflict_document_id")
        return str(v) if v is not None else None

    @property
    def conflict_path(self) -> Optional[str]:
        v = self.payload.get("conflict_path")
        return str(v) if v is not None else None


class ProtectedFileError(OpenDriveError):
    """Raised when a sandbox token attempts to mutate a protected agent instruction file."""


class ScopeDeniedError(OpenDriveError):
    """Raised when a sandbox token attempts to access outside its drive or folder prefix."""


class LeaseHeldError(OpenDriveError):
    """Raised when acquiring a file lease fails because another actor currently holds it."""

    @property
    def holder(self) -> Optional[Dict[str, Any]]:
        v = self.payload.get("holder")
        return v if isinstance(v, dict) else None
