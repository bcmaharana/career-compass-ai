"""Shared FastAPI dependencies: database sessions, current identity
resolution, and RBAC enforcement.

This module is the seam between "framework" and "everything else" — it's
where concrete adapters (SQLAlchemy sessions, the InternalJWTProvider)
get wired into application services via Depends(), so application
services themselves only ever see interfaces (see
docs/architecture/backend-architecture.md, "Dependency Injection").
"""

from __future__ import annotations

import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from functools import lru_cache
from uuid import UUID

from fastapi import Depends, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.ext.asyncio import AsyncSession

from app.adapters.ai_providers.anthropic_provider import AnthropicProvider
from app.adapters.ai_providers.groq_provider import GroqProvider
from app.adapters.db.account_deletion import SqlAlchemyAccountDeletionRepository
from app.adapters.db.base import async_session_factory, set_tenant_context
from app.adapters.db.repositories import (
    SqlAlchemyAuditEventRepository,
    SqlAlchemyCareerGoalRepository,
    SqlAlchemyCareerHighlightRepository,
    SqlAlchemyCareerProfileRepository,
    SqlAlchemyCertificationRepository,
    SqlAlchemyEducationRepository,
    SqlAlchemyExperienceRepository,
    SqlAlchemyFeatureFlagRepository,
    SqlAlchemyKeyAchievementRepository,
    SqlAlchemyOrganizationRepository,
    SqlAlchemyPeerEndorsementRepository,
    SqlAlchemyPendingSignupRepository,
    SqlAlchemyPersonalPhoneLoginRepository,
    SqlAlchemyProfileSkillRepository,
    SqlAlchemyRoleRepository,
    SqlAlchemyTargetRoleRepository,
    SqlAlchemyTenantContextBinder,
    SqlAlchemyTenantRepository,
    SqlAlchemyUserRepository,
)
from app.adapters.db.repositories.ai_platform import (
    SqlAlchemyInvocationLogger,
    SqlAlchemyModelRegistry,
    SqlAlchemyPromptRegistry,
)
from app.adapters.db.repositories.career_intelligence import (
    SqlAlchemyCategoryParentRepository,
    SqlAlchemyCikgRoleRepository,
    SqlAlchemyCompetencyRepository,
    SqlAlchemyPrerequisiteOfEdgeRepository,
    SqlAlchemyRelatedSkillRepository,
    SqlAlchemyRoleProgressesToEdgeRepository,
    SqlAlchemyRoleRequiredSkillRepository,
    SqlAlchemySkillAliasRepository,
    SqlAlchemySkillCategoryMembershipRepository,
    SqlAlchemySkillCategoryRepository,
    SqlAlchemySkillCompetencyMembershipRepository,
    SqlAlchemySkillRepository,
    SqlAlchemySpecializesEdgeRepository,
    SqlAlchemySynonymOfEdgeRepository,
)
from app.adapters.db.repositories.career_profile import SqlAlchemyCareerProfileVersionRepository
from app.adapters.db.repositories.chat import (
    SqlAlchemyChatConversationRepository,
    SqlAlchemyChatMessageRepository,
)
from app.adapters.db.repositories.governance import (
    SqlAlchemyContentHistoryRepository,
    SqlAlchemyContentRevisionRepository,
)
from app.adapters.db.repositories.interview_prep import (
    SqlAlchemyInterviewQuestionRepository,
    SqlAlchemyInterviewTopicRepository,
)
from app.adapters.db.repositories.jd_tailoring import (
    SqlAlchemyJdTailoringMessageRepository,
    SqlAlchemyJdTailoringSessionRepository,
)
from app.adapters.db.repositories.job_application_tracking import (
    SqlAlchemyInterviewRoundRepository,
    SqlAlchemyJobApplicationRepository,
    SqlAlchemyRecruiterContactRepository,
)
from app.adapters.db.repositories.learning_intelligence import (
    SqlAlchemyLearningItemRepository,
    SqlAlchemyLearningRecommendationRepository,
)
from app.adapters.db.repositories.opportunity_intelligence import (
    SqlAlchemyJobListingCacheRepository,
)
from app.adapters.db.repositories.platform_admin import (
    SqlAlchemyPlatformAdminRepository,
    SqlAlchemyPlatformSettingsRepository,
)
from app.adapters.db.repositories.resume_intelligence import SqlAlchemyResumeRepository
from app.adapters.db.repositories.search import SqlAlchemySearchRepository
from app.adapters.db.repositories.showcase_page import (
    SqlAlchemyPublicShareLinkRepository,
    SqlAlchemyShowcasePageRepository,
)
from app.adapters.email.resend_provider import ResendEmailProvider
from app.adapters.identity_providers.firebase_phone import FirebasePhoneVerifier
from app.adapters.identity_providers.internal_jwt import InternalJWTProvider, verify_access_token
from app.adapters.job_listings.adzuna_provider import AdzunaJobProvider
from app.adapters.parsing.resume_text_extractor import PdfDocxTextExtractor
from app.adapters.quotes.zen_quotes_provider import ZenQuotesProvider
from app.adapters.storage.s3_object_storage import S3ObjectStorageRepository
from app.ai_platform.llm_service.provider_interface import LLMProviderInterface
from app.ai_platform.llm_service.service import LLMService
from app.application.ai_platform.model_preference_service import ModelPreferenceService
from app.application.career_intelligence.catalog_query_service import CatalogQueryService
from app.application.career_intelligence.content_revision_service import ContentRevisionService
from app.application.career_intelligence.search_service import SearchService
from app.application.career_intelligence.skill_alias_admin_service import SkillAliasAdminService
from app.application.career_intelligence.skill_alias_resolution_service import (
    SkillAliasResolutionService,
)
from app.application.career_profile.career_goal_service import CareerGoalService
from app.application.career_profile.career_highlight_service import CareerHighlightService
from app.application.career_profile.career_profile_service import CareerProfileService
from app.application.career_profile.career_profile_summary_service import (
    CareerProfileSummaryService,
)
from app.application.career_profile.certification_service import CertificationService
from app.application.career_profile.clear_profile_service import ClearCareerProfileService
from app.application.career_profile.education_service import EducationService
from app.application.career_profile.experience_service import ExperienceService
from app.application.career_profile.key_achievement_service import KeyAchievementService
from app.application.career_profile.peer_endorsement_service import PeerEndorsementService
from app.application.career_profile.profile_skill_service import ProfileSkillService
from app.application.career_profile.public_certification_service import (
    PublicCertificationService,
)
from app.application.career_profile.public_profile_skill_service import PublicProfileSkillService
from app.application.career_profile.resume_export_service import ResumeExportService
from app.application.career_profile.target_role_service import TargetRoleService
from app.application.chat.chat_service import ChatService
from app.application.identity.audit_service import AuditService
from app.application.identity.authenticate_user import AuthenticateUserService
from app.application.identity.delete_account import DeleteAccountService
from app.application.identity.get_current_user import GetCurrentUserService
from app.application.identity.handle_service import HandleService
from app.application.identity.list_audit_events import ListAuditEventsService
from app.application.identity.list_feature_flags import ListFeatureFlagsService
from app.application.identity.platform_account_deletion import PlatformAccountDeletionService
from app.application.identity.platform_handoff import PlatformHandoffService
from app.application.identity.register_tenant import RegisterTenantService
from app.application.identity.request_organization_signup import (
    RequestOrganizationSignupService,
)
from app.application.identity.request_personal_signup import RequestPersonalSignupService
from app.application.identity.update_user_profile import UpdateUserProfileService
from app.application.identity.verify_signup import VerifySignupService
from app.application.interview_prep.interview_answer_service import InterviewAnswerService
from app.application.interview_prep.interview_prep_summary_service import (
    InterviewPrepSummaryService,
)
from app.application.interview_prep.interview_question_service import InterviewQuestionService
from app.application.interview_prep.interview_topic_service import InterviewTopicService
from app.application.jd_tailoring.jd_extraction_service import JdExtractionService
from app.application.jd_tailoring.jd_tailoring_intake_service import JdTailoringIntakeService
from app.application.jd_tailoring.jd_tailoring_session_service import JdTailoringSessionService
from app.application.jd_tailoring.tailored_resume_service import TailoredResumeService
from app.application.job_application_tracking.interview_round_service import (
    InterviewRoundService,
)
from app.application.job_application_tracking.job_application_service import (
    JobApplicationService,
)
from app.application.job_application_tracking.job_application_summary_service import (
    JobApplicationSummaryService,
)
from app.application.job_application_tracking.recruiter_contact_service import (
    RecruiterContactService,
)
from app.application.learning_intelligence.learning_item_service import LearningItemService
from app.application.learning_intelligence.learning_recommendation_service import (
    LearningRecommendationService,
)
from app.application.opportunity_intelligence.career_path_service import CareerPathService
from app.application.opportunity_intelligence.job_listing_service import JobListingService
from app.application.opportunity_intelligence.job_search_preference_service import (
    JobSearchPreferenceService,
)
from app.application.platform_admin.grant_service import PlatformAdminService
from app.application.platform_admin.settings_service import PlatformSettingsService
from app.application.quotes.quote_of_the_day_service import QuoteOfTheDayService
from app.application.resume_intelligence.resume_extraction_service import ResumeExtractionService
from app.application.resume_intelligence.resume_merge_service import ResumeMergeService
from app.application.showcase_page.public_share_link_service import PublicShareLinkService
from app.application.showcase_page.public_sharing_service import PublicSharingService
from app.application.showcase_page.public_showcase_service import PublicShowcaseService
from app.application.showcase_page.showcase_page_service import ShowcasePageService
from app.application.skill_intelligence.gap_analysis_service import GapAnalysisService
from app.application.system_status.system_status_service import SystemStatusService
from app.core.config import get_settings
from app.core.exceptions import ForbiddenError, UnauthorizedError
from app.core.identity_provider_interface import IdentityClaims
from app.core.logging import get_logger
from app.core.security import create_access_token, decode_access_token
from app.domain.identity.authorization import has_permission
from app.domain.identity.entities import Role

logger = get_logger(__name__)
_bearer_scheme = HTTPBearer(auto_error=False)
SESSION_COOKIE_NAME = "ccai_session"
SESSION_COOKIE_PATH = "/api/v1/identity"


def set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        secure=get_settings().is_production,
        samesite="lax",
        path=SESSION_COOKIE_PATH,
    )


def clear_session_cookie(response: Response) -> None:
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        httponly=True,
        secure=get_settings().is_production,
        samesite="lax",
        path=SESSION_COOKIE_PATH,
    )


async def get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """Plain session, no tenant context — for pre-auth flows
    (registration, login) that bind tenant context themselves once they
    know which tenant is in play.
    """
    async with async_session_factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


async def get_current_identity(
    response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> IdentityClaims:
    """Resolve and verify the caller's identity from the Authorization
    header. Every protected route depends on this (directly or via
    require_permission) rather than decoding tokens itself.

    Also implements a sliding session: if the token is past the halfway
    point of its lifetime, a fresh one is minted and returned via the
    `X-Refreshed-Token` response header and HttpOnly session cookie. The
    frontend swaps in the new token and uses that cookie to restore the
    session after a page reload. This reuses the already-verified access
    token's claims, so a session only extends as a side effect of active
    API use and a truly idle session still expires on schedule.
    """
    if credentials is None:
        raise UnauthorizedError("Missing bearer token.", code="MISSING_TOKEN")

    identity = verify_access_token(credentials.credentials)
    _refresh_token_if_stale(credentials.credentials, identity, response)
    return identity


def _refresh_token_if_stale(
    token: str, identity: IdentityClaims, response: Response
) -> str | None:
    settings = get_settings()
    try:
        payload = decode_access_token(token)
    except Exception:  # noqa: BLE001 -- already verified above; defensive no-op only
        return None

    issued_at = payload.get("iat")
    if issued_at is None:
        return None

    age_seconds = time.time() - issued_at
    half_life_seconds = (settings.jwt_access_token_expire_minutes * 60) / 2
    if age_seconds < half_life_seconds:
        return None

    refreshed_token = create_access_token(
        subject=identity.user_id,
        extra_claims={
            "tenant_id": identity.tenant_id,
            "email": identity.email,
            "full_name": identity.full_name,
            "first_name": identity.first_name,
            "last_name": identity.last_name,
            "salutation": identity.salutation,
            "last_login_at": identity.last_login_at,
            "roles": list(identity.roles),
        },
    )
    response.headers["X-Refreshed-Token"] = refreshed_token
    set_session_cookie(response, refreshed_token)
    return refreshed_token


async def get_tenant_scoped_session(
    identity: IdentityClaims = Depends(get_current_identity),
) -> AsyncGenerator[AsyncSession, None]:
    """A session with RLS tenant context already bound from the caller's
    verified JWT. Every protected route that touches tenant-owned data
    should depend on this instead of get_db_session.
    """
    async with async_session_factory() as session:
        try:
            await set_tenant_context(session, UUID(identity.tenant_id))
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


def get_role_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyRoleRepository:
    return SqlAlchemyRoleRepository(session)


async def get_current_user_roles(
    identity: IdentityClaims = Depends(get_current_identity),
    roles: SqlAlchemyRoleRepository = Depends(get_role_repository),
) -> list[Role]:
    return await roles.list_for_user(UUID(identity.tenant_id), UUID(identity.user_id))


def require_permission(permission_code: str) -> Callable[..., Awaitable[IdentityClaims]]:
    """Dependency factory: returns a FastAPI dependency that raises
    ForbiddenError unless the current user holds `permission_code` via
    at least one of their assigned roles.

    Usage: `Depends(require_permission("audit_event:read"))` in a route
    signature. Enforced at the API layer (this module) but the actual
    has_permission check is pure domain logic
    (app/domain/identity/authorization.py) — this function's only job is
    wiring the current user's roles into that check and raising the
    right HTTP-mappable exception if it fails.
    """

    async def dependency(
        identity: IdentityClaims = Depends(get_current_identity),
        roles: list[Role] = Depends(get_current_user_roles),
    ) -> IdentityClaims:
        if not has_permission(roles, permission_code):
            raise ForbiddenError(
                f"Missing required permission: {permission_code}", code="PERMISSION_DENIED"
            )
        return identity

    return dependency


def get_platform_admin_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyPlatformAdminRepository:
    """Plain session, no tenant context — platform_admins carries no RLS
    (see its own module docstring), so there's no tenant to scope to.
    """
    return SqlAlchemyPlatformAdminRepository(session)


def require_platform_permission(
    *permission_codes: str,
) -> Callable[..., Awaitable[IdentityClaims]]:
    """Dependency factory: the cross-tenant equivalent of
    require_permission. Checks the caller's own platform_admins grant
    directly by (tenant_id, user_id) from their JWT — no RLS-scoped role
    resolution involved, since this table has no RLS at all.

    Accepts one or more codes with OR semantics (any one is enough) —
    e.g. GET /platform-admin/settings accepts either
    platform.settings.view or platform.settings.edit, since someone
    granted edit-only access with no view grant would otherwise see
    "You don't have access to this page" despite genuinely being able
    to edit it once there — a real gap caught live granting exactly
    that combination. The single-code call sites (PATCH .../settings,
    the /admins.* routes) are unaffected; a single string is just the
    degenerate case of "any of one code."
    """

    async def dependency(
        identity: IdentityClaims = Depends(get_current_identity),
        grants: SqlAlchemyPlatformAdminRepository = Depends(get_platform_admin_repository),
    ) -> IdentityClaims:
        grant = await grants.get_for_user(UUID(identity.tenant_id), UUID(identity.user_id))
        if grant is None or not any(code in grant.permission_codes for code in permission_codes):
            raise ForbiddenError(
                f"Missing required platform permission: {' or '.join(permission_codes)}",
                code="PLATFORM_PERMISSION_DENIED",
            )
        return identity

    return dependency


def get_audit_service(session: AsyncSession = Depends(get_tenant_scoped_session)) -> AuditService:
    return AuditService(SqlAlchemyAuditEventRepository(session))


def get_request_ip(request: Request) -> str | None:
    return request.client.host if request.client else None


# --- Pre-auth flow wiring (tenant registration, login) ---
# These use the plain (non-tenant-scoped) session because the tenant
# either doesn't exist yet (registration) or isn't known until the
# request body is parsed (login) — the services themselves call
# TenantContextBinder.bind() once they know which tenant is in play.
# See app/application/identity/register_tenant.py and authenticate_user.py.


def get_tenant_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyTenantRepository:
    return SqlAlchemyTenantRepository(session)


def get_organization_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyOrganizationRepository:
    return SqlAlchemyOrganizationRepository(session)


def get_user_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyUserRepository:
    return SqlAlchemyUserRepository(session)


def get_role_repository_plain(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyRoleRepository:
    return SqlAlchemyRoleRepository(session)


def get_personal_phone_login_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyPersonalPhoneLoginRepository:
    """Plain (unscoped) session — used for phone login's pre-auth,
    cross-tenant lookup, before any tenant context exists. See
    get_personal_phone_login_repository_scoped for the tenant-scoped
    variant Settings > Profile writes through instead. Defined here
    (ahead of get_authenticate_user_service) rather than alongside its
    sibling get_pending_signup_repository further down — Depends()
    default args are evaluated at function-definition time, top to
    bottom, so a forward reference to a not-yet-defined function raises
    NameError at import time (hit this exact class of bug once already
    in this file, see get_email_provider/get_object_storage's own
    placement history)."""
    return SqlAlchemyPersonalPhoneLoginRepository(session)


def get_tenant_context_binder(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyTenantContextBinder:
    return SqlAlchemyTenantContextBinder(session)


def get_plain_audit_service(session: AsyncSession = Depends(get_db_session)) -> AuditService:
    return AuditService(SqlAlchemyAuditEventRepository(session))


def get_internal_jwt_provider(
    users: SqlAlchemyUserRepository = Depends(get_user_repository),
    roles: SqlAlchemyRoleRepository = Depends(get_role_repository_plain),
) -> InternalJWTProvider:
    return InternalJWTProvider(users=users, roles=roles)


def get_register_tenant_service(
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    organizations: SqlAlchemyOrganizationRepository = Depends(get_organization_repository),
    users: SqlAlchemyUserRepository = Depends(get_user_repository),
    roles: SqlAlchemyRoleRepository = Depends(get_role_repository_plain),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_tenant_context_binder),
    audit: AuditService = Depends(get_plain_audit_service),
) -> RegisterTenantService:
    return RegisterTenantService(
        tenants=tenants,
        organizations=organizations,
        users=users,
        roles=roles,
        tenant_context=tenant_context,
        audit=audit,
    )


# Process-wide (lru_cache), not per-request — same rationale as
# get_anthropic_provider below. Returns None rather than raising when
# Firebase isn't configured yet (FIREBASE_PROJECT_ID/
# FIREBASE_SERVICE_ACCOUNT_FILE unset, or the key file isn't there yet)
# so that email/password login — which shares get_authenticate_user_service
# below — is never broken by an incomplete or absent phone-login setup;
# AuthenticateUserService.execute_phone turns a None verifier into a
# clean "not configured" error instead.
@lru_cache
def get_firebase_phone_verifier() -> FirebasePhoneVerifier | None:
    settings = get_settings()
    if not settings.firebase_project_id or not settings.firebase_service_account_file:
        return None
    try:
        return FirebasePhoneVerifier(
            project_id=settings.firebase_project_id,
            service_account_file=settings.firebase_service_account_file,
        )
    except Exception:
        logger.warning(
            "firebase_phone_verifier_init_failed",
            project_id=settings.firebase_project_id,
            service_account_file=settings.firebase_service_account_file,
        )
        return None


def get_authenticate_user_service(
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_tenant_context_binder),
    identity_provider: InternalJWTProvider = Depends(get_internal_jwt_provider),
    audit: AuditService = Depends(get_plain_audit_service),
    phone_verifier: FirebasePhoneVerifier | None = Depends(get_firebase_phone_verifier),
    personal_phone_logins: SqlAlchemyPersonalPhoneLoginRepository = Depends(
        get_personal_phone_login_repository
    ),
) -> AuthenticateUserService:
    return AuthenticateUserService(
        tenants=tenants,
        tenant_context=tenant_context,
        identity_provider=identity_provider,
        audit=audit,
        phone_verifier=phone_verifier,
        personal_phone_logins=personal_phone_logins,
    )


def get_platform_handoff_service(
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    users: SqlAlchemyUserRepository = Depends(get_user_repository),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_tenant_context_binder),
    identity_provider: InternalJWTProvider = Depends(get_internal_jwt_provider),
    register_tenant: RegisterTenantService = Depends(get_register_tenant_service),
    audit: AuditService = Depends(get_plain_audit_service),
) -> PlatformHandoffService:
    return PlatformHandoffService(
        tenants=tenants,
        users=users,
        tenant_context=tenant_context,
        identity_provider=identity_provider,
        register_tenant=register_tenant,
        audit=audit,
    )


def get_platform_account_deletion_service(
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    users: SqlAlchemyUserRepository = Depends(get_user_repository),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_tenant_context_binder),
    session: AsyncSession = Depends(get_db_session),
) -> PlatformAccountDeletionService:
    return PlatformAccountDeletionService(
        tenants=tenants,
        users=users,
        account_deletion=SqlAlchemyAccountDeletionRepository(session),
        tenant_context=tenant_context,
    )


# Process-wide (lru_cache), not per-request — same rationale as
# get_anthropic_provider/get_quote_provider (a plain httpx-based
# adapter, no reason to reconstruct it every request).
@lru_cache
def get_email_provider() -> ResendEmailProvider:
    return ResendEmailProvider(get_settings())


async def get_resend_from_email(session: AsyncSession = Depends(get_db_session)) -> str:
    """The default sender address, resolved from platform_settings (the
    admin-editable "resend_from_email" key) at request time, falling
    back to the static RESEND_FROM_EMAIL env value if no admin has ever
    edited it. A plain session, not get_platform_settings_repository —
    that dependency is defined later in this file (see the "Platform
    admin wiring" section below) and Depends() default arguments are
    resolved at function-definition time, so referencing it here would
    raise NameError at import time.
    """
    setting = await SqlAlchemyPlatformSettingsRepository(session).get("resend_from_email")
    return setting.value if setting else get_settings().resend_from_email


async def get_resend_welcome_from_email(session: AsyncSession = Depends(get_db_session)) -> str:
    """Same as get_resend_from_email, for the "resend_welcome_from_email" key."""
    setting = await SqlAlchemyPlatformSettingsRepository(session).get("resend_welcome_from_email")
    return setting.value if setting else get_settings().resend_welcome_from_email


def get_pending_signup_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyPendingSignupRepository:
    return SqlAlchemyPendingSignupRepository(session)


def get_request_personal_signup_service(
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    pending_signups: SqlAlchemyPendingSignupRepository = Depends(get_pending_signup_repository),
    email_provider: ResendEmailProvider = Depends(get_email_provider),
    from_email: str = Depends(get_resend_from_email),
) -> RequestPersonalSignupService:
    return RequestPersonalSignupService(
        tenants=tenants,
        pending_signups=pending_signups,
        email_provider=email_provider,
        frontend_base_url=get_settings().frontend_base_url,
        from_email=from_email,
    )


def get_request_organization_signup_service(
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    pending_signups: SqlAlchemyPendingSignupRepository = Depends(get_pending_signup_repository),
    email_provider: ResendEmailProvider = Depends(get_email_provider),
    from_email: str = Depends(get_resend_from_email),
) -> RequestOrganizationSignupService:
    return RequestOrganizationSignupService(
        tenants=tenants,
        pending_signups=pending_signups,
        email_provider=email_provider,
        frontend_base_url=get_settings().frontend_base_url,
        from_email=from_email,
    )


def get_verify_signup_service(
    pending_signups: SqlAlchemyPendingSignupRepository = Depends(get_pending_signup_repository),
    register_tenant: RegisterTenantService = Depends(get_register_tenant_service),
    users: SqlAlchemyUserRepository = Depends(get_user_repository),
    identity_provider: InternalJWTProvider = Depends(get_internal_jwt_provider),
    email_provider: ResendEmailProvider = Depends(get_email_provider),
    welcome_from_email: str = Depends(get_resend_welcome_from_email),
) -> VerifySignupService:
    return VerifySignupService(
        pending_signups=pending_signups,
        register_tenant=register_tenant,
        users=users,
        identity_provider=identity_provider,
        email_provider=email_provider,
        welcome_from_email=welcome_from_email,
    )


# --- Platform admin wiring (protected, but genuinely cross-tenant) ---
# Every repository here uses get_db_session (no tenant context) since
# platform_admins/platform_settings carry no RLS at all — see
# app/domain/platform_admin/entities.py's module docstring.


def get_platform_settings_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyPlatformSettingsRepository:
    return SqlAlchemyPlatformSettingsRepository(session)


def get_platform_admin_service(
    grants: SqlAlchemyPlatformAdminRepository = Depends(get_platform_admin_repository),
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    users: SqlAlchemyUserRepository = Depends(get_user_repository),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_tenant_context_binder),
) -> PlatformAdminService:
    return PlatformAdminService(
        grants=grants, tenants=tenants, users=users, tenant_context=tenant_context
    )


def get_platform_settings_service(
    settings_repo: SqlAlchemyPlatformSettingsRepository = Depends(get_platform_settings_repository),
) -> PlatformSettingsService:
    return PlatformSettingsService(settings_repo)


# --- Post-auth flow wiring (protected routes) ---
# These use get_tenant_scoped_session, which binds RLS context from the
# caller's already-verified JWT (see get_tenant_scoped_session above).


def get_user_repository_scoped(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyUserRepository:
    return SqlAlchemyUserRepository(session)


def get_personal_phone_login_repository_scoped(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyPersonalPhoneLoginRepository:
    """Same underlying session as get_user_repository_scoped/
    get_role_repository within a request (FastAPI caches Depends() per
    callable per request) — required so UpdateUserProfileService's
    profile-field save and this table's upsert/delete commit or roll
    back together as one transaction, not two independent ones."""
    return SqlAlchemyPersonalPhoneLoginRepository(session)


def get_feature_flag_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyFeatureFlagRepository:
    return SqlAlchemyFeatureFlagRepository(session)


def get_current_user_service(
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
    roles: SqlAlchemyRoleRepository = Depends(get_role_repository),
) -> GetCurrentUserService:
    return GetCurrentUserService(users=users, roles=roles)


def get_update_user_profile_service(
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
    roles: SqlAlchemyRoleRepository = Depends(get_role_repository),
    tenants: SqlAlchemyTenantRepository = Depends(get_tenant_repository),
    personal_phone_logins: SqlAlchemyPersonalPhoneLoginRepository = Depends(
        get_personal_phone_login_repository_scoped
    ),
    platform_admins: SqlAlchemyPlatformAdminRepository = Depends(get_platform_admin_repository),
) -> UpdateUserProfileService:
    return UpdateUserProfileService(
        users=users,
        roles=roles,
        tenants=tenants,
        personal_phone_logins=personal_phone_logins,
        platform_admins=platform_admins,
    )


def get_account_deletion_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyAccountDeletionRepository:
    return SqlAlchemyAccountDeletionRepository(session)


def get_audit_event_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyAuditEventRepository:
    return SqlAlchemyAuditEventRepository(session)


def get_list_audit_events_service(
    audit_events: SqlAlchemyAuditEventRepository = Depends(get_audit_event_repository),
) -> ListAuditEventsService:
    return ListAuditEventsService(audit_events)


def get_list_feature_flags_service(
    feature_flags: SqlAlchemyFeatureFlagRepository = Depends(get_feature_flag_repository),
) -> ListFeatureFlagsService:
    return ListFeatureFlagsService(feature_flags)


# --- Career Profile domain wiring ---
# All career-profile data is self-service (a user manages their own
# profile/experience/education/certifications/goals), so these endpoints
# only require an authenticated identity — no additional RBAC permission
# — unlike the admin-facing audit-events/feature-flags endpoints above.


def get_career_profile_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyCareerProfileRepository:
    return SqlAlchemyCareerProfileRepository(session)


def get_career_profile_version_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyCareerProfileVersionRepository:
    return SqlAlchemyCareerProfileVersionRepository(session)


def get_experience_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyExperienceRepository:
    return SqlAlchemyExperienceRepository(session)


def get_education_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyEducationRepository:
    return SqlAlchemyEducationRepository(session)


def get_certification_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyCertificationRepository:
    return SqlAlchemyCertificationRepository(session)


def get_profile_skill_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyProfileSkillRepository:
    return SqlAlchemyProfileSkillRepository(session)


def get_career_goal_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyCareerGoalRepository:
    return SqlAlchemyCareerGoalRepository(session)


def get_target_role_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyTargetRoleRepository:
    return SqlAlchemyTargetRoleRepository(session)


def get_object_storage() -> S3ObjectStorageRepository:
    return S3ObjectStorageRepository(get_settings())


def get_delete_account_service(
    account_deletion: SqlAlchemyAccountDeletionRepository = Depends(
        get_account_deletion_repository
    ),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> DeleteAccountService:
    return DeleteAccountService(
        account_deletion=account_deletion, photo_storage=storage, resume_storage=storage
    )


def get_career_profile_service(
    profiles: SqlAlchemyCareerProfileRepository = Depends(get_career_profile_repository),
    versions: SqlAlchemyCareerProfileVersionRepository = Depends(
        get_career_profile_version_repository
    ),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> CareerProfileService:
    return CareerProfileService(profiles, versions, storage)


def get_career_highlight_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyCareerHighlightRepository:
    return SqlAlchemyCareerHighlightRepository(session)


def get_key_achievement_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyKeyAchievementRepository:
    return SqlAlchemyKeyAchievementRepository(session)


def get_peer_endorsement_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyPeerEndorsementRepository:
    return SqlAlchemyPeerEndorsementRepository(session)


def get_resume_export_service(
    profiles: SqlAlchemyCareerProfileRepository = Depends(get_career_profile_repository),
    experiences: SqlAlchemyExperienceRepository = Depends(get_experience_repository),
    educations: SqlAlchemyEducationRepository = Depends(get_education_repository),
    certifications: SqlAlchemyCertificationRepository = Depends(get_certification_repository),
    career_highlights: SqlAlchemyCareerHighlightRepository = Depends(
        get_career_highlight_repository
    ),
    key_achievements: SqlAlchemyKeyAchievementRepository = Depends(get_key_achievement_repository),
    career_goals: SqlAlchemyCareerGoalRepository = Depends(get_career_goal_repository),
    peer_endorsements: SqlAlchemyPeerEndorsementRepository = Depends(
        get_peer_endorsement_repository
    ),
    target_roles: SqlAlchemyTargetRoleRepository = Depends(get_target_role_repository),
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> ResumeExportService:
    return ResumeExportService(
        profiles=profiles,
        experiences=experiences,
        educations=educations,
        certifications=certifications,
        career_highlights=career_highlights,
        key_achievements=key_achievements,
        career_goals=career_goals,
        peer_endorsements=peer_endorsements,
        target_roles=target_roles,
        users=users,
        storage=storage,
    )


def get_career_highlight_service(
    highlights: SqlAlchemyCareerHighlightRepository = Depends(get_career_highlight_repository),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
) -> CareerHighlightService:
    return CareerHighlightService(highlights, career_profiles)


def get_key_achievement_service(
    achievements: SqlAlchemyKeyAchievementRepository = Depends(get_key_achievement_repository),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
) -> KeyAchievementService:
    return KeyAchievementService(achievements, career_profiles)


def get_peer_endorsement_service(
    endorsements: SqlAlchemyPeerEndorsementRepository = Depends(get_peer_endorsement_repository),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
) -> PeerEndorsementService:
    return PeerEndorsementService(endorsements, career_profiles)


def get_experience_service(
    experiences: SqlAlchemyExperienceRepository = Depends(get_experience_repository),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
) -> ExperienceService:
    return ExperienceService(experiences, career_profiles)


def get_education_service(
    educations: SqlAlchemyEducationRepository = Depends(get_education_repository),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
) -> EducationService:
    return EducationService(educations, career_profiles)


def get_public_share_link_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyPublicShareLinkRepository:
    return SqlAlchemyPublicShareLinkRepository(session)


def get_certification_service(
    certifications: SqlAlchemyCertificationRepository = Depends(get_certification_repository),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
    share_links: SqlAlchemyPublicShareLinkRepository = Depends(
        get_public_share_link_repository
    ),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> CertificationService:
    return CertificationService(certifications, career_profiles, share_links, storage)


def get_profile_skill_service(
    skills: SqlAlchemyProfileSkillRepository = Depends(get_profile_skill_repository),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
    share_links: SqlAlchemyPublicShareLinkRepository = Depends(
        get_public_share_link_repository
    ),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> ProfileSkillService:
    return ProfileSkillService(skills, career_profiles, share_links, storage)


def get_career_goal_service(
    goals: SqlAlchemyCareerGoalRepository = Depends(get_career_goal_repository),
) -> CareerGoalService:
    return CareerGoalService(goals)


def get_clear_career_profile_service(
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
    experiences: ExperienceService = Depends(get_experience_service),
    educations: EducationService = Depends(get_education_service),
    certifications: CertificationService = Depends(get_certification_service),
    career_highlights: CareerHighlightService = Depends(get_career_highlight_service),
    key_achievements: KeyAchievementService = Depends(get_key_achievement_service),
    peer_endorsements: PeerEndorsementService = Depends(get_peer_endorsement_service),
    career_goals: CareerGoalService = Depends(get_career_goal_service),
) -> ClearCareerProfileService:
    return ClearCareerProfileService(
        career_profiles,
        experiences,
        educations,
        certifications,
        career_highlights,
        key_achievements,
        peer_endorsements,
        career_goals,
    )


def get_career_profile_summary_service(
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
    experiences: ExperienceService = Depends(get_experience_service),
    educations: EducationService = Depends(get_education_service),
    certifications: CertificationService = Depends(get_certification_service),
    career_highlights: CareerHighlightService = Depends(get_career_highlight_service),
    key_achievements: KeyAchievementService = Depends(get_key_achievement_service),
) -> CareerProfileSummaryService:
    return CareerProfileSummaryService(
        career_profiles,
        experiences,
        educations,
        certifications,
        career_highlights,
        key_achievements,
    )


def get_target_role_service(
    target_roles: SqlAlchemyTargetRoleRepository = Depends(get_target_role_repository),
) -> TargetRoleService:
    return TargetRoleService(target_roles)


# --- AI Platform wiring (Phase 4) ---
# get_anthropic_provider / get_ollama_provider are process-wide
# (lru_cache), not per-request — same rationale as get_quote_provider
# below (the Anthropic one wraps an AsyncAnthropic client that manages
# its own httpx connection pool; the Ollama one is stateless but there's
# no reason to reconstruct it every request either). The prompt/model
# registries and invocation logger are per-request since they need the
# request's (possibly tenant-scoped) DB session.


@lru_cache
def get_anthropic_provider() -> AnthropicProvider:
    return AnthropicProvider(get_settings())


@lru_cache
def get_groq_provider() -> GroqProvider:
    return GroqProvider(get_settings())


# get_ollama_provider / get_ollama_embedding_provider were removed
# 2026-09-08 along with the local Ollama chat models and the CIKG
# semantic-search embedding step — see
# app/adapters/ai_providers/ollama_provider.py's and
# ollama_embedding_provider.py's module docstrings for the full
# reasoning. The provider classes themselves are still there if a
# paid embedding provider ever justifies bringing this back.


def get_prompt_registry(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyPromptRegistry:
    return SqlAlchemyPromptRegistry(session)


def get_model_registry(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyModelRegistry:
    return SqlAlchemyModelRegistry(session)


def get_invocation_logger(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyInvocationLogger:
    return SqlAlchemyInvocationLogger(session)


def get_llm_service(
    anthropic_provider: AnthropicProvider = Depends(get_anthropic_provider),
    groq_provider: GroqProvider = Depends(get_groq_provider),
    prompts: SqlAlchemyPromptRegistry = Depends(get_prompt_registry),
    models: SqlAlchemyModelRegistry = Depends(get_model_registry),
    invocations: SqlAlchemyInvocationLogger = Depends(get_invocation_logger),
) -> LLMService:
    # Keyed by ModelVersion.provider — a new provider is one more entry
    # here plus its own adapter, not a change to LLMService. "ollama" was
    # removed 2026-09-08 (see get_ollama_provider's old location above).
    providers: dict[str, LLMProviderInterface] = {
        "anthropic": anthropic_provider,
        "groq": groq_provider,
    }
    return LLMService(providers=providers, prompts=prompts, models=models, invocations=invocations)


def get_model_preference_service(
    models: SqlAlchemyModelRegistry = Depends(get_model_registry),
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
) -> ModelPreferenceService:
    return ModelPreferenceService(models, users)


# --- Chat domain wiring (UI enhancement brief Part 1.2) ---
# Self-service, same as Career Profile above — a user only ever sends
# messages into / continues their own conversations.


def get_chat_conversation_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyChatConversationRepository:
    return SqlAlchemyChatConversationRepository(session)


def get_chat_message_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyChatMessageRepository:
    return SqlAlchemyChatMessageRepository(session)


def get_chat_service(
    conversations: SqlAlchemyChatConversationRepository = Depends(get_chat_conversation_repository),
    messages: SqlAlchemyChatMessageRepository = Depends(get_chat_message_repository),
    llm_service: LLMService = Depends(get_llm_service),
) -> ChatService:
    return ChatService(conversations, messages, llm_service)


# --- Resume Intelligence domain wiring (Phase 5) ---
# Self-service, same as Career Profile above. get_resume_text_extractor
# is process-wide (lru_cache) — PdfDocxTextExtractor is stateless, no
# reason to reconstruct it every request.


def get_resume_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyResumeRepository:
    return SqlAlchemyResumeRepository(session)


@lru_cache
def get_resume_text_extractor() -> PdfDocxTextExtractor:
    return PdfDocxTextExtractor()


def get_resume_extraction_service(
    resumes: SqlAlchemyResumeRepository = Depends(get_resume_repository),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
    extractor: PdfDocxTextExtractor = Depends(get_resume_text_extractor),
    llm_service: LLMService = Depends(get_llm_service),
) -> ResumeExtractionService:
    return ResumeExtractionService(resumes, storage, extractor, llm_service)


def get_resume_merge_service(
    resumes: SqlAlchemyResumeRepository = Depends(get_resume_repository),
    experiences: ExperienceService = Depends(get_experience_service),
    educations: EducationService = Depends(get_education_service),
    certifications: CertificationService = Depends(get_certification_service),
    career_highlights: CareerHighlightService = Depends(get_career_highlight_service),
    key_achievements: KeyAchievementService = Depends(get_key_achievement_service),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
    target_roles: TargetRoleService = Depends(get_target_role_service),
) -> ResumeMergeService:
    return ResumeMergeService(
        resumes,
        experiences,
        educations,
        certifications,
        career_highlights,
        key_achievements,
        career_profiles,
        target_roles,
    )


# --- Opportunity Intelligence wiring (Phase 6) ---
# get_adzuna_provider is process-wide (lru_cache), same rationale as
# get_quote_provider below — a plain httpx-based adapter, no reason to
# reconstruct it every request.


@lru_cache
def get_adzuna_provider() -> AdzunaJobProvider:
    return AdzunaJobProvider(get_settings())


def get_job_listing_cache_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyJobListingCacheRepository:
    # Not tenant-scoped — job_listing_cache is global reference data
    # (see its model's docstring), same as CIKG's repositories.
    return SqlAlchemyJobListingCacheRepository(session)


def get_job_listing_service(
    cache: SqlAlchemyJobListingCacheRepository = Depends(get_job_listing_cache_repository),
    provider: AdzunaJobProvider = Depends(get_adzuna_provider),
    target_roles: TargetRoleService = Depends(get_target_role_service),
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
) -> JobListingService:
    return JobListingService(cache, provider, target_roles, users)


def get_job_search_preference_service(
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
) -> JobSearchPreferenceService:
    return JobSearchPreferenceService(users)


# get_career_path_service is defined further below, after get_search_service
# — Depends() default arguments resolve at function-definition time, so
# referencing get_search_service here before it exists would raise
# NameError at import (see the Platform Admin section of CLAUDE.md for
# this exact gotcha hit once already in this file).


# --- Learning Intelligence wiring (Phase 7) ---


def get_learning_item_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyLearningItemRepository:
    return SqlAlchemyLearningItemRepository(session)


def get_learning_item_service(
    items: SqlAlchemyLearningItemRepository = Depends(get_learning_item_repository),
) -> LearningItemService:
    return LearningItemService(items)


def get_learning_recommendation_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyLearningRecommendationRepository:
    return SqlAlchemyLearningRecommendationRepository(session)


# --- Quote of the day wiring (UI enhancement brief Part 1.3) ---
# get_quote_provider is process-wide (lru_cache), not per-request — the
# provider's in-memory daily cache (see ZenQuotesProvider) would reset on
# every request otherwise, defeating the point of caching it at all.


@lru_cache
def get_quote_provider() -> ZenQuotesProvider:
    return ZenQuotesProvider(get_settings())


def get_quote_of_the_day_service(
    provider: ZenQuotesProvider = Depends(get_quote_provider),
) -> QuoteOfTheDayService:
    return QuoteOfTheDayService(provider)


# --- Dashboard System Status wiring ---
# Status-only (no restart execution) — see SystemStatusService's own
# docstring for why. A fresh instance per request is fine, unlike the
# quote provider above: there's no in-process cache to preserve, every
# call performs live checks.


def get_system_status_service() -> SystemStatusService:
    return SystemStatusService(get_settings())


# --- Skill Intelligence domain wiring (Phase 3, simplified per ADR-005) ---
# The catalog/proficiency/category model (Skill, SkillCategory, UserSkill,
# RoleTag, TargetRoleSkill) was removed entirely — Gap Analysis is now pure
# computation over career_profile's two existing services (My Skills reads
# straight off CareerProfileService via the career-profile router; Target
# Role Skill Requirements reads/writes straight off TargetRoleService).


def get_gap_analysis_service(
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
    target_roles: TargetRoleService = Depends(get_target_role_service),
) -> GapAnalysisService:
    return GapAnalysisService(career_profiles, target_roles)


# get_learning_recommendation_service depends on get_gap_analysis_service
# and get_llm_service, both defined above — must come after both, same
# Depends()-resolves-at-definition-time constraint noted elsewhere in
# this file.
def get_learning_recommendation_service(
    recommendations: SqlAlchemyLearningRecommendationRepository = Depends(
        get_learning_recommendation_repository
    ),
    gap_analysis: GapAnalysisService = Depends(get_gap_analysis_service),
    llm: LLMService = Depends(get_llm_service),
    target_roles: TargetRoleService = Depends(get_target_role_service),
) -> LearningRecommendationService:
    return LearningRecommendationService(recommendations, gap_analysis, llm, target_roles)


# --- Interview Preparation wiring ---
# S3ObjectStorageRepository satisfies PrivateObjectStorageRepository
# structurally (same instance get_object_storage already returns for
# ResumeExtractionService/ResumeExportService) — no new storage wiring
# needed, just injecting the existing get_object_storage dependency.


def get_interview_topic_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyInterviewTopicRepository:
    return SqlAlchemyInterviewTopicRepository(session)


def get_interview_topic_service(
    topics: SqlAlchemyInterviewTopicRepository = Depends(get_interview_topic_repository),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> InterviewTopicService:
    return InterviewTopicService(topics, storage)


def get_interview_question_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyInterviewQuestionRepository:
    return SqlAlchemyInterviewQuestionRepository(session)


def get_interview_question_service(
    questions: SqlAlchemyInterviewQuestionRepository = Depends(get_interview_question_repository),
    topics: SqlAlchemyInterviewTopicRepository = Depends(get_interview_topic_repository),
) -> InterviewQuestionService:
    return InterviewQuestionService(questions, topics)


def get_interview_answer_service(
    questions: SqlAlchemyInterviewQuestionRepository = Depends(get_interview_question_repository),
    topics: SqlAlchemyInterviewTopicRepository = Depends(get_interview_topic_repository),
    career_profile: CareerProfileService = Depends(get_career_profile_service),
    target_roles: TargetRoleService = Depends(get_target_role_service),
    llm: LLMService = Depends(get_llm_service),
) -> InterviewAnswerService:
    return InterviewAnswerService(questions, topics, career_profile, target_roles, llm)


# get_interview_prep_summary_service depends on get_target_role_service,
# defined above — must come after it, same Depends()-resolves-at-
# definition-time constraint noted elsewhere in this file.
def get_interview_prep_summary_service(
    topics: SqlAlchemyInterviewTopicRepository = Depends(get_interview_topic_repository),
    questions: SqlAlchemyInterviewQuestionRepository = Depends(get_interview_question_repository),
    target_roles: TargetRoleService = Depends(get_target_role_service),
) -> InterviewPrepSummaryService:
    return InterviewPrepSummaryService(topics, questions, target_roles)


# --- Showcase Page / Public Sharing wiring ---
# Authenticated side: same get_tenant_scoped_session shape as every
# other domain above. See "Public (anonymous) read wiring" further down
# for the separate, un-tenant-scoped chain the public router uses.


def get_showcase_page_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyShowcasePageRepository:
    return SqlAlchemyShowcasePageRepository(session)


def get_public_share_link_repository_scoped(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyPublicShareLinkRepository:
    return SqlAlchemyPublicShareLinkRepository(session)


def get_handle_service(
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
) -> HandleService:
    return HandleService(users)


def get_public_share_link_service(
    links: SqlAlchemyPublicShareLinkRepository = Depends(get_public_share_link_repository_scoped),
    handles: HandleService = Depends(get_handle_service),
) -> PublicShareLinkService:
    return PublicShareLinkService(links, handles)


# get_showcase_page_service depends on get_target_role_service and
# get_resume_export_service, both defined above — must come after both,
# same Depends()-resolves-at-definition-time constraint noted elsewhere
# in this file. S3ObjectStorageRepository satisfies ObjectStorageRepository
# structurally (same instance get_object_storage already returns for
# CareerProfileService's own public-bucket photo uploads).
def get_showcase_page_service(
    pages: SqlAlchemyShowcasePageRepository = Depends(get_showcase_page_repository),
    target_roles: TargetRoleService = Depends(get_target_role_service),
    career_profiles: CareerProfileService = Depends(get_career_profile_service),
    resume_export: ResumeExportService = Depends(get_resume_export_service),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
    users: SqlAlchemyUserRepository = Depends(get_user_repository_scoped),
) -> ShowcasePageService:
    return ShowcasePageService(
        pages, target_roles, career_profiles, resume_export, storage, users, resume_storage=storage
    )


# get_public_sharing_service depends on get_showcase_page_service and
# get_interview_topic_service, both defined above — must come after both.
def get_public_sharing_service(
    showcase_pages: ShowcasePageService = Depends(get_showcase_page_service),
    interview_topics: InterviewTopicService = Depends(get_interview_topic_service),
    share_links: PublicShareLinkService = Depends(get_public_share_link_service),
) -> PublicSharingService:
    return PublicSharingService(showcase_pages, interview_topics, share_links)


# --- Public (anonymous) read wiring ---
# No get_current_identity anywhere in this chain — there is no JWT to
# resolve one from. Every repository below shares get_db_session's
# session (FastAPI caches a Depends() result per callable per request,
# the same mechanism get_tenant_scoped_session's many sibling repos
# above already rely on) so PublicShowcaseService's tenant_context.bind()
# call actually takes effect for the repository queries that follow it
# in the same request/transaction. See that service's own docstring.


def get_public_tenant_context_binder(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyTenantContextBinder:
    return SqlAlchemyTenantContextBinder(session)


def get_public_showcase_page_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyShowcasePageRepository:
    return SqlAlchemyShowcasePageRepository(session)


def get_public_interview_topic_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyInterviewTopicRepository:
    return SqlAlchemyInterviewTopicRepository(session)


def get_public_target_role_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyTargetRoleRepository:
    return SqlAlchemyTargetRoleRepository(session)


def get_public_user_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyUserRepository:
    return SqlAlchemyUserRepository(session)


def get_public_career_profile_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyCareerProfileRepository:
    return SqlAlchemyCareerProfileRepository(session)


def get_public_certification_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyCertificationRepository:
    return SqlAlchemyCertificationRepository(session)


def get_public_profile_skill_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyProfileSkillRepository:
    return SqlAlchemyProfileSkillRepository(session)


def get_public_showcase_service(
    share_links: SqlAlchemyPublicShareLinkRepository = Depends(get_public_share_link_repository),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_public_tenant_context_binder),
    pages: SqlAlchemyShowcasePageRepository = Depends(get_public_showcase_page_repository),
    topics: SqlAlchemyInterviewTopicRepository = Depends(get_public_interview_topic_repository),
    target_roles: SqlAlchemyTargetRoleRepository = Depends(get_public_target_role_repository),
    users: SqlAlchemyUserRepository = Depends(get_public_user_repository),
    career_profiles: SqlAlchemyCareerProfileRepository = Depends(get_public_career_profile_repository),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> PublicShowcaseService:
    return PublicShowcaseService(
        share_links, tenant_context, pages, topics, target_roles, users, career_profiles, storage
    )


def get_public_certification_service(
    share_links: SqlAlchemyPublicShareLinkRepository = Depends(get_public_share_link_repository),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_public_tenant_context_binder),
    certifications: SqlAlchemyCertificationRepository = Depends(
        get_public_certification_repository
    ),
    career_profiles: SqlAlchemyCareerProfileRepository = Depends(
        get_public_career_profile_repository
    ),
    users: SqlAlchemyUserRepository = Depends(get_public_user_repository),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> PublicCertificationService:
    return PublicCertificationService(
        share_links, tenant_context, certifications, career_profiles, users, storage
    )


def get_public_profile_skill_service(
    share_links: SqlAlchemyPublicShareLinkRepository = Depends(get_public_share_link_repository),
    tenant_context: SqlAlchemyTenantContextBinder = Depends(get_public_tenant_context_binder),
    profile_skills: SqlAlchemyProfileSkillRepository = Depends(
        get_public_profile_skill_repository
    ),
    career_profiles: SqlAlchemyCareerProfileRepository = Depends(
        get_public_career_profile_repository
    ),
    users: SqlAlchemyUserRepository = Depends(get_public_user_repository),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
) -> PublicProfileSkillService:
    return PublicProfileSkillService(
        share_links, tenant_context, profile_skills, career_profiles, users, storage
    )


# --- JD Tailoring wiring ---


def get_jd_tailoring_session_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyJdTailoringSessionRepository:
    return SqlAlchemyJdTailoringSessionRepository(session)


def get_jd_tailoring_message_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyJdTailoringMessageRepository:
    return SqlAlchemyJdTailoringMessageRepository(session)


# get_jd_tailoring_session_service depends on get_resume_export_service
# and get_llm_service, both defined above — must come after both, same
# Depends()-resolves-at-definition-time constraint noted elsewhere in
# this file. Uses ResumeExportService (not CareerProfileService) so the
# chat's grounding includes real Experience/Education/Certification
# facts (via gather_resume_data_with_master_fallback), not just
# headline + competency names — see that service's docstring for why.
def get_jd_tailoring_session_service(
    sessions: SqlAlchemyJdTailoringSessionRepository = Depends(get_jd_tailoring_session_repository),
    messages: SqlAlchemyJdTailoringMessageRepository = Depends(get_jd_tailoring_message_repository),
    resume_export: ResumeExportService = Depends(get_resume_export_service),
    llm: LLMService = Depends(get_llm_service),
) -> JdTailoringSessionService:
    return JdTailoringSessionService(sessions, messages, resume_export, llm)


def get_jd_extraction_service(
    llm: LLMService = Depends(get_llm_service),
) -> JdExtractionService:
    return JdExtractionService(llm)


# S3ObjectStorageRepository satisfies PrivateObjectStorageRepository
# structurally (same instance get_object_storage already returns for
# ResumeExportService/Interview Prep) — no new storage wiring needed.
def get_tailored_resume_service(
    sessions: SqlAlchemyJdTailoringSessionRepository = Depends(get_jd_tailoring_session_repository),
    resume_export: ResumeExportService = Depends(get_resume_export_service),
    storage: S3ObjectStorageRepository = Depends(get_object_storage),
    llm: LLMService = Depends(get_llm_service),
) -> TailoredResumeService:
    return TailoredResumeService(sessions, resume_export, storage, llm)


# --- Job Application Tracking wiring ---


def get_recruiter_contact_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyRecruiterContactRepository:
    return SqlAlchemyRecruiterContactRepository(session)


def get_job_application_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyJobApplicationRepository:
    return SqlAlchemyJobApplicationRepository(session)


def get_interview_round_repository(
    session: AsyncSession = Depends(get_tenant_scoped_session),
) -> SqlAlchemyInterviewRoundRepository:
    return SqlAlchemyInterviewRoundRepository(session)


def get_job_application_service(
    applications: SqlAlchemyJobApplicationRepository = Depends(get_job_application_repository),
    recruiters: SqlAlchemyRecruiterContactRepository = Depends(get_recruiter_contact_repository),
) -> JobApplicationService:
    return JobApplicationService(applications, recruiters)


def get_interview_round_service(
    rounds: SqlAlchemyInterviewRoundRepository = Depends(get_interview_round_repository),
    applications: SqlAlchemyJobApplicationRepository = Depends(get_job_application_repository),
) -> InterviewRoundService:
    return InterviewRoundService(rounds, applications)


def get_recruiter_contact_service(
    contacts: SqlAlchemyRecruiterContactRepository = Depends(get_recruiter_contact_repository),
) -> RecruiterContactService:
    return RecruiterContactService(contacts)


def get_job_application_summary_service(
    applications: SqlAlchemyJobApplicationRepository = Depends(get_job_application_repository),
) -> JobApplicationSummaryService:
    return JobApplicationSummaryService(applications)


# get_jd_tailoring_intake_service depends on get_jd_tailoring_session_service
# and get_job_application_service, both defined above — must come after
# both, same Depends()-resolves-at-definition-time constraint noted
# elsewhere in this file.
def get_jd_tailoring_intake_service(
    sessions: JdTailoringSessionService = Depends(get_jd_tailoring_session_service),
    job_applications: JobApplicationService = Depends(get_job_application_service),
) -> JdTailoringIntakeService:
    return JdTailoringIntakeService(sessions, job_applications)


# --- Career Intelligence Knowledge Graph wiring (Phase 4.5.1 / MVP 1) ---
# All CIKG tables are global reference data (no tenant_id, no RLS — see
# app/adapters/db/models/career_intelligence.py), so these use the plain
# get_db_session, not get_tenant_scoped_session.


def get_skill_category_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySkillCategoryRepository:
    return SqlAlchemySkillCategoryRepository(session)


def get_competency_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyCompetencyRepository:
    return SqlAlchemyCompetencyRepository(session)


def get_skill_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySkillRepository:
    return SqlAlchemySkillRepository(session)


def get_cikg_role_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyCikgRoleRepository:
    return SqlAlchemyCikgRoleRepository(session)


def get_category_parent_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyCategoryParentRepository:
    return SqlAlchemyCategoryParentRepository(session)


def get_skill_category_membership_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySkillCategoryMembershipRepository:
    return SqlAlchemySkillCategoryMembershipRepository(session)


def get_skill_competency_membership_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySkillCompetencyMembershipRepository:
    return SqlAlchemySkillCompetencyMembershipRepository(session)


def get_related_skill_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyRelatedSkillRepository:
    return SqlAlchemyRelatedSkillRepository(session)


def get_role_required_skill_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyRoleRequiredSkillRepository:
    return SqlAlchemyRoleRequiredSkillRepository(session)


def get_skill_alias_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySkillAliasRepository:
    return SqlAlchemySkillAliasRepository(session)


def get_skill_alias_admin_service(
    aliases: SqlAlchemySkillAliasRepository = Depends(get_skill_alias_repository),
) -> SkillAliasAdminService:
    return SkillAliasAdminService(aliases)


def get_prerequisite_of_edge_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyPrerequisiteOfEdgeRepository:
    return SqlAlchemyPrerequisiteOfEdgeRepository(session)


def get_specializes_edge_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySpecializesEdgeRepository:
    return SqlAlchemySpecializesEdgeRepository(session)


def get_synonym_of_edge_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySynonymOfEdgeRepository:
    return SqlAlchemySynonymOfEdgeRepository(session)


def get_role_progresses_to_edge_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyRoleProgressesToEdgeRepository:
    return SqlAlchemyRoleProgressesToEdgeRepository(session)


def get_content_revision_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyContentRevisionRepository:
    return SqlAlchemyContentRevisionRepository(session)


def get_content_history_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemyContentHistoryRepository:
    return SqlAlchemyContentHistoryRepository(session)


def get_content_revision_service(
    categories: SqlAlchemySkillCategoryRepository = Depends(get_skill_category_repository),
    competencies: SqlAlchemyCompetencyRepository = Depends(get_competency_repository),
    skills: SqlAlchemySkillRepository = Depends(get_skill_repository),
    roles: SqlAlchemyCikgRoleRepository = Depends(get_cikg_role_repository),
    category_parents: SqlAlchemyCategoryParentRepository = Depends(get_category_parent_repository),
    skill_category_memberships: SqlAlchemySkillCategoryMembershipRepository = Depends(
        get_skill_category_membership_repository
    ),
    skill_competency_memberships: SqlAlchemySkillCompetencyMembershipRepository = Depends(
        get_skill_competency_membership_repository
    ),
    related_skills: SqlAlchemyRelatedSkillRepository = Depends(get_related_skill_repository),
    role_required_skills: SqlAlchemyRoleRequiredSkillRepository = Depends(
        get_role_required_skill_repository
    ),
    prerequisite_of_edges: SqlAlchemyPrerequisiteOfEdgeRepository = Depends(
        get_prerequisite_of_edge_repository
    ),
    specializes_edges: SqlAlchemySpecializesEdgeRepository = Depends(
        get_specializes_edge_repository
    ),
    synonym_of_edges: SqlAlchemySynonymOfEdgeRepository = Depends(get_synonym_of_edge_repository),
    role_progresses_to_edges: SqlAlchemyRoleProgressesToEdgeRepository = Depends(
        get_role_progresses_to_edge_repository
    ),
    revisions: SqlAlchemyContentRevisionRepository = Depends(get_content_revision_repository),
    history: SqlAlchemyContentHistoryRepository = Depends(get_content_history_repository),
) -> ContentRevisionService:
    return ContentRevisionService(
        categories=categories,
        competencies=competencies,
        skills=skills,
        roles=roles,
        category_parents=category_parents,
        skill_category_memberships=skill_category_memberships,
        skill_competency_memberships=skill_competency_memberships,
        related_skills=related_skills,
        role_required_skills=role_required_skills,
        prerequisite_of_edges=prerequisite_of_edges,
        specializes_edges=specializes_edges,
        synonym_of_edges=synonym_of_edges,
        role_progresses_to_edges=role_progresses_to_edges,
        revisions=revisions,
        history=history,
    )


def get_catalog_query_service(
    categories: SqlAlchemySkillCategoryRepository = Depends(get_skill_category_repository),
    competencies: SqlAlchemyCompetencyRepository = Depends(get_competency_repository),
    skills: SqlAlchemySkillRepository = Depends(get_skill_repository),
    roles: SqlAlchemyCikgRoleRepository = Depends(get_cikg_role_repository),
    category_parents: SqlAlchemyCategoryParentRepository = Depends(get_category_parent_repository),
    skill_category_memberships: SqlAlchemySkillCategoryMembershipRepository = Depends(
        get_skill_category_membership_repository
    ),
    related_skills: SqlAlchemyRelatedSkillRepository = Depends(get_related_skill_repository),
    role_required_skills: SqlAlchemyRoleRequiredSkillRepository = Depends(
        get_role_required_skill_repository
    ),
    aliases: SqlAlchemySkillAliasRepository = Depends(get_skill_alias_repository),
) -> CatalogQueryService:
    return CatalogQueryService(
        categories=categories,
        competencies=competencies,
        skills=skills,
        roles=roles,
        category_parents=category_parents,
        skill_category_memberships=skill_category_memberships,
        related_skills=related_skills,
        role_required_skills=role_required_skills,
        aliases=aliases,
    )


def get_skill_alias_resolution_service(
    aliases: SqlAlchemySkillAliasRepository = Depends(get_skill_alias_repository),
    skills: SqlAlchemySkillRepository = Depends(get_skill_repository),
) -> SkillAliasResolutionService:
    return SkillAliasResolutionService(aliases, skills)


# --- CIKG search wiring (Phase 4.5.1 MVP 2A) ---
# get_embedding_model_repository/get_content_embedding_repository were
# removed 2026-09-08 (unused via DI anywhere in the app once the vector
# search step was dropped — see the note above get_search_service).

def get_search_repository(
    session: AsyncSession = Depends(get_db_session),
) -> SqlAlchemySearchRepository:
    return SqlAlchemySearchRepository(session)


# get_embedding_indexing_service was removed 2026-09-08 along with the
# CIKG semantic-search vector step — nothing in the live app called it
# through DI (scripts/embed_cikg_content.py constructs EmbeddingIndexingService
# directly, not through this module). See ollama_embedding_provider.py's
# module docstring for why the underlying feature was dropped.


def get_search_service(
    search_repo: SqlAlchemySearchRepository = Depends(get_search_repository),
    related_skills: SqlAlchemyRelatedSkillRepository = Depends(get_related_skill_repository),
    alias_resolver: SkillAliasResolutionService = Depends(get_skill_alias_resolution_service),
) -> SearchService:
    return SearchService(search_repo, related_skills, alias_resolver)


def get_career_path_service(
    target_roles: TargetRoleService = Depends(get_target_role_service),
    cikg_roles: SqlAlchemyCikgRoleRepository = Depends(get_cikg_role_repository),
    search: SearchService = Depends(get_search_service),
    edges: SqlAlchemyRoleProgressesToEdgeRepository = Depends(
        get_role_progresses_to_edge_repository
    ),
) -> CareerPathService:
    return CareerPathService(target_roles, cikg_roles, search, edges)
