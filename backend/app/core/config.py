"""Application configuration.

All configuration is loaded from environment variables (via a local .env file
in development, real environment variables in deployed environments) and
validated at startup. A missing or malformed required setting fails fast at
process start, rather than surfacing as a runtime error mid-request.

Do not read os.environ directly anywhere else in the codebase — always go
through `get_settings()` so there is a single, typed source of truth.
"""

from __future__ import annotations

from functools import lru_cache
from typing import Self

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

#: jwt_secret_key's placeholder default (below) — deliberately checked
#: against by identity, not just "is it set at all," so a genuine but
#: still-default value can never silently sign production tokens.
_PLACEHOLDER_JWT_SECRET_KEY = "change-me-in-every-environment"


class Settings(BaseSettings):
    """Typed application settings, loaded from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
    )

    # --- Application ---
    app_name: str = Field(default="career-compass-ai")
    app_env: str = Field(default="local")
    debug: bool = Field(default=False)
    log_level: str = Field(default="INFO")

    # --- Database ---
    # database_url is the restricted, non-superuser `compass_app` role
    # (infra/init-db/create-app-role.sql) — the app's actual runtime
    # connection, genuinely subject to Row-Level Security. Never point
    # this at `compass` (the migrations-only superuser role); Postgres
    # superusers always bypass RLS regardless of FORCE ROW LEVEL
    # SECURITY — confirmed live via pg_roles in both dev and prod that
    # this was a real, unenforced gap until this setting split existed.
    database_url: str = Field(
        default="postgresql+psycopg://compass_app:compass_app@localhost:5432/career_compass"
    )
    database_pool_size: int = Field(default=5)
    # migrations_database_url is `compass` (the superuser/table-owner
    # role) — used only by alembic/env.py, since DDL (CREATE TABLE,
    # ALTER TABLE ... CREATE POLICY) needs rights compass_app
    # deliberately doesn't have. Empty means "not configured" and makes
    # migrations fail loudly with a Postgres permission error rather
    # than silently running under compass_app (which would just fail on
    # the first CREATE TABLE anyway — a safe failure direction either
    # way, never a silent one).
    migrations_database_url: str = Field(default="")

    # --- Redis ---
    redis_url: str = Field(default="redis://localhost:6379/0")

    # --- Object storage ---
    # object_storage_endpoint: where the *backend* reaches the object
    # store to upload/delete files (boto3's endpoint_url). Inside Docker
    # this must be the service name (e.g. http://minio:9000) — "localhost"
    # from inside a container means the container itself, not its
    # neighbors, the same issue as DATABASE_URL.
    object_storage_endpoint: str = Field(default="http://localhost:9000")
    # object_storage_public_url: the address embedded in returned
    # photo_url values, which the *browser* loads directly — this must
    # be an address reachable from outside Docker's network (e.g.
    # http://localhost:9000, assuming MinIO's port is published to the
    # host), never the internal service name, since the browser doesn't
    # participate in Docker's internal DNS at all. Defaults to the same
    # value as object_storage_endpoint for non-Docker local dev, where
    # both really are the same address.
    object_storage_public_url: str = Field(default="http://localhost:9000")
    object_storage_access_key: str = Field(default="")
    object_storage_secret_key: str = Field(default="")
    object_storage_bucket: str = Field(default="career-compass-dev")
    # A second, deliberately private bucket for resume uploads (Phase 5).
    # object_storage_bucket is made bucket-wide public-read by
    # S3ObjectStorageRepository._ensure_bucket_exists() — correct for
    # profile photos, wrong for resumes, which carry real PII. Resumes
    # get their own bucket rather than a mixed-ACL single bucket, since
    # S3/MinIO bucket policies apply to the whole bucket.
    object_storage_resumes_bucket: str = Field(default="career-compass-resumes-dev")

    # --- Auth ---
    jwt_secret_key: str = Field(default=_PLACEHOLDER_JWT_SECRET_KEY)
    jwt_access_token_expire_minutes: int = Field(default=60)
    jwt_algorithm: str = Field(default="HS256")

    # --- AI Platform ---
    anthropic_api_key: str = Field(default="")
    # Groq's free tier is rate-limited, not metered/credit-based — no
    # billing concern from having this configured in dev.
    groq_api_key: str = Field(default="")
    # ai_default_model is documentation of intent only — the model
    # actually called is read from the ModelVersion row seeded by
    # scripts/seed_platform_defaults.py (app/adapters/db/repositories/
    # ai_platform.py's SqlAlchemyModelRegistry), per ADR-004: switching
    # models is a data change, not a code/config change.
    ai_default_model: str = Field(default="claude-sonnet-5")
    # Ollama runs on the host machine, not in Docker Compose — the
    # backend container reaches it via Docker Desktop's
    # host.docker.internal DNS name, the same "container needs a
    # different address than a browser/host process would use" pattern
    # as OBJECT_STORAGE_ENDPOINT vs OBJECT_STORAGE_PUBLIC_URL above.
    # Override to http://localhost:11434 if running the backend natively
    # instead of via Docker.
    #
    # NOT CURRENTLY READ ANYWHERE as of 2026-09-08 — both consumers
    # (OllamaProvider for chat, OllamaEmbeddingProvider for CIKG search)
    # were dropped from app/api/dependencies.py's wiring; see those
    # classes' own module docstrings for why and how to reactivate.
    # Left here (not deleted) since the provider classes themselves
    # still construct off this setting when instantiated directly.
    ollama_base_url: str = Field(default="http://host.docker.internal:11434")

    # --- CIKG search (Phase 4.5.1 MVP 2A) ---
    # NOT CURRENTLY USED as of 2026-09-08 — the vector-similarity search
    # step that read these was removed (see
    # app/application/career_intelligence/search_service.py's module
    # docstring); Ollama was the only embedding provider ever wired up,
    # and no paid alternative (e.g. Voyage AI, per cikg-semantic-search.md's
    # original dual-provider design) was ever built. Left here since
    # scripts/embed_cikg_content.py still reads them if run manually, and
    # cikg_embedding_dimensions documents the content_embeddings.embedding
    # column's actual pgvector width regardless of whether anything is
    # currently writing to it.
    cikg_embedding_model: str = Field(default="nomic-embed-text")
    cikg_embedding_dimensions: int = Field(default=768)

    # --- Phone login (Firebase Phone Auth) ---
    # Firebase does the actual SMS delivery/OTP verification; the backend
    # only ever verifies the resulting Firebase ID token (see
    # app/adapters/identity_providers/firebase_phone.py) — no OTP codes
    # or SMS provider credentials of our own to manage.
    firebase_project_id: str = Field(default="")
    # Path to a Firebase service-account JSON key (Project Settings >
    # Service Accounts > Generate new private key). Kept as a file, not
    # inline JSON in an env var, so it can be bind-mounted read-only into
    # the backend container (see infra/docker-compose.yml) rather than
    # needing multi-line JSON pasted into .env. Never commit the actual
    # key file — backend/secrets/ is gitignored.
    firebase_service_account_file: str = Field(default="")

    # --- Chat (UI enhancement brief Part 1.2) ---
    # Retention policy is an explicit open decision, not yet made — None
    # means "keep indefinitely" for now. Nothing reads this yet; it
    # exists so a future retention job has one place to source its
    # cutoff from, rather than a hardcoded value baked into that job.
    chat_retention_days: int | None = Field(default=None)

    # --- Quote of the day (UI enhancement brief Part 1.3) ---
    # An external API for now, with a known future plan to swap in a
    # custom/owned quote source (see app/adapters/quotes/) — configurable
    # rather than hardcoded in the adapter so even the *current* provider
    # can be repointed (e.g. a self-hosted mirror) without a code change.
    quote_provider_base_url: str = Field(default="https://zenquotes.io")

    # --- Email (password reset) ---
    # Resend's default onboarding@resend.dev sender works for any
    # recipient with zero domain-verification setup — switching to a
    # verified custom domain (e.g. noreply@simpleleanagile.com) later is a
    # config change only, not a code change.
    resend_api_key: str = Field(default="")
    resend_from_email: str = Field(default="onboarding@resend.dev")
    # Distinct sender identity for the post-signup welcome email only
    # (see verify_signup.py) — same Resend domain verification as
    # resend_from_email covers any address @simpleleanagile.com, so this is
    # a config-only addition, no separate Resend/DNS setup needed.
    resend_welcome_from_email: str = Field(default="onboarding@resend.dev")
    # Used to build links embedded in emails (e.g. the password-reset
    # link) — the default matches Vite's dev server port so this works
    # out of the box locally; production sets this to the real public
    # domain in .env.production.
    frontend_base_url: str = Field(default="http://localhost:5173")

    # --- Platform Identity federation (see the sibling `enterprise/platform`
    # repo and docs/adr/ADR-010-platform-identity-integration.md) ---
    # The RS256 *public* key Platform Identity signs its tokens with —
    # never a secret, safe to hold in config the same way any other
    # public key would be. Empty means the handoff endpoint is
    # unconfigured and returns a clear error rather than a broken 500,
    # same "degrade to a clean error, not silently misbehave" pattern
    # firebase_project_id/firebase_service_account_file already use for
    # phone login.
    platform_identity_public_key_pem: str = Field(default="")
    # Base URL of the Platform Identity service itself (e.g.
    # "https://simpleleanagile.com" in prod, "http://host.docker.internal:8001"
    # in dev) — used by PlatformHandoffService to make one extra call
    # back (GET /api/v1/auth/me/profile, using the very platform token
    # already being verified) to sync the full profile field set into
    # this tenant's local User row. Empty means profile sync is simply
    # skipped (best-effort, non-fatal) rather than erroring the whole
    # handoff — see platform_profile_sync.py.
    platform_identity_base_url: str = Field(default="")

    # --- Platform admin bootstrap ---
    # The one seed-time bootstrap step this genuinely needs: with no
    # platform admins granted yet, nobody could ever reach the admin
    # page to grant the first one. Comma-separated list of accounts to
    # grant every platform.* permission to (idempotent — a no-op on
    # repeat runs once granted). Each entry is either a bare email
    # (Personal account, tenant resolved via derive_personal_subdomain,
    # same as login) or "subdomain:email" (Enterprise account, explicit
    # subdomain — same shape the login form itself requires for
    # Enterprise). Example:
    #   PLATFORM_ADMIN_BOOTSTRAP_ACCOUNTS=scaledbrain:owner@example.com,owner@gmail.com
    # Empty by default so a fresh environment with no owner configured
    # yet just skips this step rather than guessing who the owner is.
    platform_admin_bootstrap_accounts: str = Field(default="")

    # --- Opportunity Intelligence (Adzuna job listings, Phase 6) ---
    # Free-tier signup at developer.adzuna.com — no billing concern, but
    # rate-limited (~1,000 calls/month), which is why job listings are
    # cached (see app/adapters/db/models/opportunity_intelligence.py)
    # rather than fetched fresh on every request.
    adzuna_app_id: str = Field(default="")
    adzuna_app_key: str = Field(default="")
    adzuna_base_url: str = Field(default="https://api.adzuna.com/v1/api/jobs")

    @property
    def is_local(self) -> bool:
        return self.app_env == "local"

    @property
    def is_production(self) -> bool:
        return self.app_env == "production"

    @model_validator(mode="after")
    def _reject_placeholder_jwt_secret_in_production(self) -> Self:
        """The placeholder default is intentionally usable in dev/local
        (it's what lets a script mint a JWT locally without touching a
        real secret — see CLAUDE.md's account-recovery investigation),
        but it's plaintext in this public repo — if APP_ENV=production
        were ever reached with JWT_SECRET_KEY unset/misconfigured, the
        app would otherwise silently start and sign/verify tokens with
        a value anyone can read, letting a caller forge a token for any
        tenant/user. Fail fast at settings-construction time instead.
        """
        if self.is_production and self.jwt_secret_key == _PLACEHOLDER_JWT_SECRET_KEY:
            raise ValueError(
                "JWT_SECRET_KEY is still the placeholder default in a production "
                "environment (APP_ENV=production) — set a real, unique secret."
            )
        return self


@lru_cache
def get_settings() -> Settings:
    """Return the process-wide Settings singleton.

    Cached so environment variables are read once per process, and so
    FastAPI's Depends(get_settings) reuses the same validated instance
    everywhere it's injected.
    """
    return Settings()
