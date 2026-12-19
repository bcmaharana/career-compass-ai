"""Real, permanent account (tenant) deletion.

The one place allowed to issue ordered multi-table deletes directly
against the session — same "raw session access is a deliberate, narrow
exception" precedent as set_tenant_context in app/adapters/db/base.py.
Application services never see this session-level detail.

No foreign key in this schema has ON DELETE CASCADE (confirmed live
against the real schema, not assumed) — deletion order matters and is
enforced here explicitly, children before parents. See
app/application/identity/delete_account.py's docstring for why this
approach was chosen over adding CASCADE to every FK, and for the known,
accepted edge cases (content_revisions.reviewed_by,
platform_admins.granted_by_user_id) this doesn't handle — both are
NOT NULL FKs a deleted user can be referenced by from *outside* their
own tenant, which this file's tenant-scoped deletes can't reach.
"""

from __future__ import annotations

from typing import Any, cast
from uuid import UUID

from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.adapters.db.models.ai_platform import AIInvocationModel
from app.adapters.db.models.career_profile import (
    CareerGoalModel,
    CareerHighlightModel,
    CareerProfileModel,
    CareerProfileVersionModel,
    CertificationModel,
    EducationModel,
    ExperienceModel,
    KeyAchievementModel,
    PeerEndorsementModel,
    ProfileSkillModel,
    TargetRoleModel,
)
from app.adapters.db.models.chat import ChatConversationModel, ChatMessageModel
from app.adapters.db.models.identity import (
    AuditEventModel,
    FeatureFlagModel,
    OrganizationModel,
    PasswordResetTokenModel,
    PersonalPhoneLoginModel,
    RoleModel,
    TenantModel,
    UserModel,
    UserRoleModel,
)
from app.adapters.db.models.interview_prep import InterviewQuestionModel, InterviewTopicModel
from app.adapters.db.models.jd_tailoring import JdTailoringMessageModel, JdTailoringSessionModel
from app.adapters.db.models.job_application_tracking import (
    InterviewRoundModel,
    JobApplicationModel,
    RecruiterContactModel,
)
from app.adapters.db.models.learning_intelligence import (
    LearningItemModel,
    LearningRecommendationSetModel,
)
from app.adapters.db.models.platform_admin import PlatformAdminModel, PlatformSettingModel
from app.adapters.db.models.resume_intelligence import ResumeModel
from app.adapters.db.models.showcase_page import PublicShareLinkModel, ShowcasePageModel
from app.domain.identity.account_deletion import TenantDeletionArtifacts


def _columns_of(block: dict[str, object]) -> list[dict[str, Any]]:
    """`ShowcasePageModel.blocks`/`InterviewTopicModel.blocks` are typed
    `list[dict[str, object]]` at the ORM layer (SQLAlchemy's JSON type has
    no finer-grained shape) — `object` isn't iterable to mypy's strict
    check, so this narrows a block's "columns" entry to the actual
    `list[dict[str, Any]]` shape both blocks JSON columns really hold,
    once, for both loops below that need to walk into a block's columns."""
    return cast("list[dict[str, Any]]", block.get("columns", []))


def _interview_topic_image_keys(column: dict[str, Any]) -> list[str]:
    keys = (
        [str(column["image_key"])]
        if column.get("type") == "image" and column.get("image_key")
        else []
    )
    diagram_data = column.get("diagram_data")
    if isinstance(diagram_data, dict):
        shapes = diagram_data.get("shapes")
        if isinstance(shapes, list):
            keys.extend(
                str(shape["image_key"])
                for shape in shapes
                if isinstance(shape, dict)
                and shape.get("kind") == "image"
                and shape.get("image_key")
            )
    return keys


class SqlAlchemyAccountDeletionRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def delete_tenant(self, tenant_id: UUID) -> TenantDeletionArtifacts:
        """Deletes every row this tenant owns, in dependency order, and
        returns what existed in object storage for it (DB is the source
        of truth, same best-effort convention
        CareerProfileService.delete_photo already established).
        """
        profile_ids_subq = select(CareerProfileModel.id).where(
            CareerProfileModel.tenant_id == tenant_id
        )
        conversation_ids_subq = select(ChatConversationModel.id).where(
            ChatConversationModel.tenant_id == tenant_id
        )

        photo_result = await self._session.execute(
            select(CareerProfileModel.id, CareerProfileModel.photo_url).where(
                CareerProfileModel.tenant_id == tenant_id,
                CareerProfileModel.photo_url.is_not(None),
            )
        )
        profile_photos = [(row.id, row.photo_url) for row in photo_result]

        # Collect Interview Topic (Article) image keys before deleting the
        # rows — same best-effort "DB is the source of truth" convention
        # as profile_photos/resume_file_keys above. Since the 2026-08-24
        # content-blocks restructuring, an image key is no longer a single
        # column — it lives per image-type column inside each topic's
        # `blocks` JSON (private-bucket keys, unlike ShowcasePage's own
        # blocks above which hold public-bucket URLs directly).
        topic_blocks_result = await self._session.execute(
            select(InterviewTopicModel.blocks).where(InterviewTopicModel.tenant_id == tenant_id)
        )
        interview_topic_image_keys = [
            key
            for blocks in topic_blocks_result.scalars().all()
            for block in blocks
            for column in _columns_of(block)
            for key in _interview_topic_image_keys(column)
        ]

        # Collect tailored-resume file keys before deleting the rows —
        # same best-effort "DB is the source of truth" convention as
        # profile_photos/resume_file_keys/interview_topic_image_keys.
        tailored_resume_result = await self._session.execute(
            select(
                JdTailoringSessionModel.tailored_resume_docx_key,
                JdTailoringSessionModel.tailored_resume_pdf_key,
            ).where(JdTailoringSessionModel.tenant_id == tenant_id)
        )
        tailored_resume_file_keys = [
            key
            for row in tailored_resume_result
            for key in (row.tailored_resume_docx_key, row.tailored_resume_pdf_key)
            if key is not None
        ]

        # Collect Showcase Page image-block URLs before deleting the
        # rows — same best-effort convention as the others above. Raw
        # URLs, not keys: blocks is a JSON list with no dedicated
        # image-key column to select, and the key itself isn't
        # separately persisted (see
        # showcase_page_service.showcase_block_image_key_from_url,
        # which the caller uses to reconstruct it from the URL).
        # Each block is now a ROW of one or more COLUMNS (2026-08-24
        # multi-column restructuring) — a real bug caught building the
        # Articles equivalent of this same collection logic: this loop
        # still checked block.get("type")/block.get("image_url"), which
        # no longer exist at the block level at all (only "id"/"columns"
        # do now), so it was silently collecting zero image URLs for
        # cleanup ever since that restructuring — fixed by iterating each
        # row's columns instead.
        showcase_pages_result = await self._session.execute(
            select(
                ShowcasePageModel.blocks,
                ShowcasePageModel.background_image_url,
                ShowcasePageModel.resume_file_key,
            ).where(ShowcasePageModel.tenant_id == tenant_id)
        )
        showcase_pages_rows = showcase_pages_result.all()
        showcase_block_image_urls = [
            str(column["image_url"])
            for blocks, _background_image_url, _resume_file_key in showcase_pages_rows
            for block in blocks
            for column in _columns_of(block)
            if column.get("type") == "image" and column.get("image_url")
        ] + [
            background_image_url
            for _blocks, background_image_url, _resume_file_key in showcase_pages_rows
            if background_image_url
        ]
        showcase_resume_file_keys = [
            resume_file_key
            for _blocks, _background_image_url, resume_file_key in showcase_pages_rows
            if resume_file_key
        ]

        # 1. Career-profile sub-entities (-> career_profiles.id)
        for model in (
            CareerHighlightModel,
            CareerProfileVersionModel,
            CertificationModel,
            ProfileSkillModel,
            EducationModel,
            ExperienceModel,
            KeyAchievementModel,
            PeerEndorsementModel,
        ):
            await self._session.execute(
                delete(model).where(model.career_profile_id.in_(profile_ids_subq))
            )

        # 2. chat_messages (-> chat_conversations.id)
        await self._session.execute(
            delete(ChatMessageModel).where(
                ChatMessageModel.conversation_id.in_(conversation_ids_subq)
            )
        )

        # 2b. jd_tailoring_messages (-> jd_tailoring_sessions.id) and
        # interview_rounds (-> job_applications.id) — neither has
        # ON DELETE CASCADE (same "no FK in this schema has CASCADE"
        # convention as chat_messages), so both must be deleted before
        # step 3 removes their parent rows below.
        jd_tailoring_session_ids_subq = select(JdTailoringSessionModel.id).where(
            JdTailoringSessionModel.tenant_id == tenant_id
        )
        await self._session.execute(
            delete(JdTailoringMessageModel).where(
                JdTailoringMessageModel.session_id.in_(jd_tailoring_session_ids_subq)
            )
        )
        job_application_ids_subq = select(JobApplicationModel.id).where(
            JobApplicationModel.tenant_id == tenant_id
        )
        await self._session.execute(
            delete(InterviewRoundModel).where(
                InterviewRoundModel.job_application_id.in_(job_application_ids_subq)
            )
        )

        # Collect resume file_keys before deleting the rows.
        result = await self._session.execute(
            select(ResumeModel.file_key).where(ResumeModel.tenant_id == tenant_id)
        )
        resume_file_keys = list(result.scalars().all())

        certification_files_result = await self._session.execute(
            select(
                CertificationModel.certificate_file_key,
                CertificationModel.badge_image_key,
            ).where(CertificationModel.tenant_id == tenant_id)
        )
        certification_file_keys = [
            key
            for row in certification_files_result
            for key in (row.certificate_file_key, row.badge_image_key)
            if key is not None
        ]
        profile_skill_files_result = await self._session.execute(
            select(ProfileSkillModel.skill_file_key, ProfileSkillModel.badge_image_key).where(
                ProfileSkillModel.tenant_id == tenant_id
            )
        )
        profile_skill_file_keys = [
            key
            for row in profile_skill_files_result
            for key in (row.skill_file_key, row.badge_image_key)
            if key is not None
        ]

        # 3. Direct tenant_id/user_id children. Deliberately a different
        # loop variable name than step 1's `model` — mypy infers each
        # for-loop's variable type from its own tuple, and reusing the
        # same name across two loops with different (non-overlapping)
        # model unions confuses that narrowing into a false
        # "incompatible types in assignment" error.
        for direct_model in (
            CareerProfileModel,
            ChatConversationModel,
            ResumeModel,
            AIInvocationModel,
            AuditEventModel,
            PasswordResetTokenModel,
            PersonalPhoneLoginModel,
            CareerGoalModel,
            # Both reference target_role_id — must be deleted before step 4's
            # target_roles delete below (LearningItem's FK is ON DELETE
            # SET NULL, but LearningRecommendationSet's is NOT NULL and
            # would otherwise block it, same as CareerProfile/Resume above).
            LearningItemModel,
            LearningRecommendationSetModel,
            # Deleting these cascades (ON DELETE CASCADE, a real DB-level
            # FK constraint that fires regardless of how the row is
            # deleted) to their InterviewTopicScopeTagModel/
            # InterviewQuestionScopeTagModel rows automatically — no
            # separate cleanup needed for those two tables. Order
            # relative to target_roles below isn't a hard requirement
            # (topic_id/target_role_id on the scope-tag tables are also
            # ON DELETE CASCADE), unlike LearningRecommendationSet's
            # NOT NULL FK above.
            InterviewQuestionModel,
            InterviewTopicModel,
            # All three cross-references from these are ON DELETE SET
            # NULL (target_role_id, jd_tailoring_session_id/recruiter_id,
            # same target_role_id precedent as CareerGoal/LearningItem
            # above) — order among these three and relative to
            # target_roles below doesn't matter.
            JobApplicationModel,
            JdTailoringSessionModel,
            RecruiterContactModel,
            UserRoleModel,
            PlatformAdminModel,
            # Both reference target_role_id — must be deleted before
            # step 4's target_roles delete below, same reasoning as
            # CareerGoal/LearningItem above (ShowcasePageModel's FK is
            # ON DELETE CASCADE so this is technically redundant with
            # that, but explicit here for the same reason
            # CareerProfileModel — which also has a target_role_id FK —
            # is never left to an implicit cascade either).
            # PublicShareLinkModel has NO FK to either showcase_pages or
            # interview_topics (resource_id is a plain polymorphic
            # pointer, not a real FK — see that model's own docstring),
            # so nothing cascades it automatically; it's the direct
            # cause of the FK violation this loop entry fixes (its
            # user_id FK blocks step 5's users delete otherwise).
            ShowcasePageModel,
            PublicShareLinkModel,
        ):
            await self._session.execute(
                delete(direct_model).where(direct_model.tenant_id == tenant_id)
            )

        # platform_settings.updated_by_user_id is nullable and genuinely
        # global (not tenant-owned) — clear the attribution rather than
        # deleting the setting itself, which would wrongly destroy real
        # platform config just because whoever last edited it also had
        # their account deleted.
        await self._session.execute(
            update(PlatformSettingModel)
            .where(
                PlatformSettingModel.updated_by_user_id.in_(
                    select(UserModel.id).where(UserModel.tenant_id == tenant_id)
                )
            )
            .values(updated_by_user_id=None)
        )
        # Known, accepted edge case (same shape as content_revisions.reviewed_by,
        # see this file's module docstring): platform_admins.granted_by_user_id
        # is NOT NULL — if this tenant's user granted platform-admin access to
        # a still-existing admin in a *different* tenant, deleting this
        # tenant correctly fails loudly (FK violation) rather than silently
        # leaving that grant's "granted by" attribution dangling. Not
        # expected to come up in practice at this app's admin-count scale.

        # 4. target_roles — after career_profiles/resumes (both reference
        # target_role_id) are already gone.
        await self._session.execute(
            delete(TargetRoleModel).where(TargetRoleModel.tenant_id == tenant_id)
        )

        # 5. users, organizations, and only this tenant's own roles/
        # feature_flags rows — equality against tenant_id never matches
        # the global tenant_id IS NULL rows, so those are untouched.
        await self._session.execute(delete(UserModel).where(UserModel.tenant_id == tenant_id))
        await self._session.execute(
            delete(OrganizationModel).where(OrganizationModel.tenant_id == tenant_id)
        )
        await self._session.execute(delete(RoleModel).where(RoleModel.tenant_id == tenant_id))
        await self._session.execute(
            delete(FeatureFlagModel).where(FeatureFlagModel.tenant_id == tenant_id)
        )

        # 6. tenants — last.
        await self._session.execute(delete(TenantModel).where(TenantModel.id == tenant_id))

        await self._session.flush()
        return TenantDeletionArtifacts(
            resume_file_keys=resume_file_keys,
            certification_file_keys=certification_file_keys,
            profile_skill_file_keys=profile_skill_file_keys,
            profile_photos=profile_photos,
            interview_topic_image_keys=interview_topic_image_keys,
            tailored_resume_file_keys=tailored_resume_file_keys,
            showcase_block_image_urls=showcase_block_image_urls,
            showcase_resume_file_keys=showcase_resume_file_keys,
        )
