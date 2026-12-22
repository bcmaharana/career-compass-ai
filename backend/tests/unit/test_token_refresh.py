"""Unit tests for the sliding-session token refresh logic.

See app/api/dependencies.py's get_current_identity docstring for the
design: a token past the halfway point of its configured lifetime gets
silently reissued via the X-Refreshed-Token response header, so active
use keeps extending the session while genuine idle time still expires it
on schedule.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import jwt
import pytest
from fastapi import Response
from httpx import AsyncClient

from app.api.dependencies import (
    SESSION_COOKIE_NAME,
    _refresh_token_if_stale,
    set_session_cookie,
)
from app.core.config import get_settings
from app.core.identity_provider_interface import IdentityClaims
from app.core.security import create_access_token


def _make_token(*, issued_at: datetime) -> str:
    """Builds a token with an explicit iat — create_access_token always
    uses "now", so a test that needs an *old* token has to construct one
    directly with the same secret/algorithm the app itself uses.
    """
    settings = get_settings()
    payload = {
        "sub": "user-1",
        "iat": issued_at,
        "exp": issued_at + timedelta(minutes=settings.jwt_access_token_expire_minutes),
        "tenant_id": "tenant-1",
        "email": "test@example.com",
        "roles": ["employee"],
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def _identity() -> IdentityClaims:
    return IdentityClaims(
        user_id="user-1",
        tenant_id="tenant-1",
        email="test@example.com",
        full_name="Test User",
        first_name="Test",
        last_name="User",
        salutation="Dr.",
        last_login_at="2026-07-20T10:00:00+00:00",
        roles=("employee",),
    )


def _session_token(*, issued_at: datetime | None = None) -> str:
    settings = get_settings()
    extra_claims = {
        "tenant_id": "00000000-0000-0000-0000-000000000002",
        "email": "test@example.com",
        "full_name": "Test User",
        "first_name": "Test",
        "last_name": "User",
        "salutation": None,
        "last_login_at": None,
        "roles": ["employee"],
    }
    if issued_at is not None:
        return jwt.encode(
            {
                "sub": "00000000-0000-0000-0000-000000000001",
                "iat": issued_at,
                "exp": issued_at + timedelta(minutes=settings.jwt_access_token_expire_minutes),
                **extra_claims,
            },
            settings.jwt_secret_key,
            algorithm=settings.jwt_algorithm,
        )

    return create_access_token(
        subject="00000000-0000-0000-0000-000000000001",
        extra_claims=extra_claims,
    )


@pytest.mark.unit
class TestSlidingSessionRefresh:
    def test_fresh_token_is_not_refreshed(self) -> None:
        token = _make_token(issued_at=datetime.now(UTC))
        response = Response()

        _refresh_token_if_stale(token, _identity(), response)

        assert "X-Refreshed-Token" not in response.headers


    def test_token_past_half_life_is_refreshed(self) -> None:
        settings = get_settings()
        half_life = timedelta(minutes=settings.jwt_access_token_expire_minutes / 2)
        # Comfortably past the halfway point, but still short of expiry.
        issued_at = datetime.now(UTC) - half_life - timedelta(minutes=1)
        token = _make_token(issued_at=issued_at)
        response = Response()

        _refresh_token_if_stale(token, _identity(), response)

        assert "X-Refreshed-Token" in response.headers
        new_token = response.headers["X-Refreshed-Token"]
        assert new_token != token

        # The reissued token should carry the same identity forward.
        decoded = jwt.decode(
            new_token, settings.jwt_secret_key, algorithms=[settings.jwt_algorithm]
        )
        assert decoded["sub"] == "user-1"
        assert decoded["tenant_id"] == "tenant-1"
        assert decoded["roles"] == ["employee"]
        # Regression check: a refreshed token must carry first_name/
        # last_name forward too, not just full_name — these were added
        # to the claims after full_name already existed, and the refresh
        # path had to be updated separately to not silently drop them.
        assert decoded["first_name"] == "Test"
        assert decoded["last_name"] == "User"
        assert decoded["salutation"] == "Dr."
        assert decoded["last_login_at"] == "2026-07-20T10:00:00+00:00"

    def test_token_just_under_half_life_is_not_yet_refreshed(self) -> None:
        settings = get_settings()
        half_life = timedelta(minutes=settings.jwt_access_token_expire_minutes / 2)
        issued_at = datetime.now(UTC) - half_life + timedelta(minutes=1)
        token = _make_token(issued_at=issued_at)
        response = Response()

        _refresh_token_if_stale(token, _identity(), response)

        assert "X-Refreshed-Token" not in response.headers


@pytest.mark.unit
class TestSessionCookieEndpoints:
    def test_production_session_cookie_is_http_only_and_secure(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            "app.api.dependencies.get_settings",
            lambda: SimpleNamespace(is_production=True),
        )
        response = Response()

        set_session_cookie(response, "access-token")

        cookie = response.headers["set-cookie"]
        assert "HttpOnly" in cookie
        assert "Secure" in cookie
        assert "SameSite=lax" in cookie

    async def test_restore_without_cookie_returns_no_content(self, client: AsyncClient) -> None:
        response = await client.post("/api/v1/identity/session")

        assert response.status_code == 204

    async def test_restore_returns_session_for_valid_cookie(self, client: AsyncClient) -> None:
        token = _session_token()

        response = await client.post(
            "/api/v1/identity/session",
            headers={"Cookie": f"{SESSION_COOKIE_NAME}={token}"},
        )

        assert response.status_code == 200
        assert response.json()["access_token"] == token
        assert response.json()["email"] == "test@example.com"

    async def test_restore_clears_expired_cookie(self, client: AsyncClient) -> None:
        settings = get_settings()
        expired_issued_at = datetime.now(UTC) - timedelta(
            minutes=settings.jwt_access_token_expire_minutes + 1
        )
        token = _session_token(issued_at=expired_issued_at)

        response = await client.post(
            "/api/v1/identity/session",
            headers={"Cookie": f"{SESSION_COOKIE_NAME}={token}"},
        )

        assert response.status_code == 204
        assert "Max-Age=0" in response.headers["set-cookie"]
        assert "Path=/api/v1/identity" in response.headers["set-cookie"]

    async def test_restore_refreshes_cookie_after_half_life(self, client: AsyncClient) -> None:
        settings = get_settings()
        issued_at = datetime.now(UTC) - timedelta(
            minutes=settings.jwt_access_token_expire_minutes / 2 + 1
        )
        token = _session_token(issued_at=issued_at)

        response = await client.post(
            "/api/v1/identity/session",
            headers={"Cookie": f"{SESSION_COOKIE_NAME}={token}"},
        )

        refreshed_token = response.headers["X-Refreshed-Token"]
        assert response.status_code == 200
        assert response.json()["access_token"] == refreshed_token
        assert "HttpOnly" in response.headers["set-cookie"]
        assert "Path=/api/v1/identity" in response.headers["set-cookie"]

    async def test_logout_clears_session_cookie(self, client: AsyncClient) -> None:
        response = await client.post("/api/v1/identity/logout")

        assert response.status_code == 204
        assert "Max-Age=0" in response.headers["set-cookie"]
        assert "Path=/api/v1/identity" in response.headers["set-cookie"]
