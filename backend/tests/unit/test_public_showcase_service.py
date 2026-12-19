"""Unit tests for PublicShowcaseService — the anonymous read path. Fake
repositories/binder, no database. Focused on the contract that matters
most for this service: a share key resolves ONLY when it exists, points
at the right resource type, AND the live resource is still public — and
every failure mode returns None (never a distinguishing error).
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

import pytest

from app.application.showcase_page.public_showcase_service import PublicShowcaseService
from app.domain.career_profile.entities import CareerProfile, TargetRole
from app.domain.identity.entities import User
from app.domain.interview_prep.entities import ArticleBlock, ArticleColumn, InterviewTopic
from app.domain.showcase_page.entities import (
    PublicShareLink,
    ShowcaseBlock,
    ShowcaseColumn,
    ShowcasePage,
)

pytestmark = pytest.mark.unit


class FakePublicShareLinkRepository:
    def __init__(self) -> None:
        self.by_key: dict[str, PublicShareLink] = {}

    async def get_by_key(self, share_key: str) -> PublicShareLink | None:
        return self.by_key.get(share_key)

    async def get_by_resource(
        self, resource_type: str, resource_id: uuid.UUID
    ) -> PublicShareLink | None:
        for link in self.by_key.values():
            if link.resource_type == resource_type and link.resource_id == resource_id:
                return link
        return None

    async def create(self, link: PublicShareLink) -> PublicShareLink:
        raise NotImplementedError("not used by PublicShowcaseService")


class FakeTenantContextBinder:
    def __init__(self) -> None:
        self.bound: list[uuid.UUID] = []

    async def bind(self, tenant_id: uuid.UUID) -> None:
        self.bound.append(tenant_id)


class FakeShowcasePageRepository:
    def __init__(self) -> None:
        self.pages: dict[uuid.UUID, ShowcasePage] = {}

    async def create(self, page: ShowcasePage) -> ShowcasePage:
        raise NotImplementedError

    async def get_by_target_role(
        self, tenant_id: uuid.UUID, target_role_id: uuid.UUID
    ) -> ShowcasePage | None:
        raise NotImplementedError

    async def get_by_id(self, tenant_id: uuid.UUID, page_id: uuid.UUID) -> ShowcasePage | None:
        page = self.pages.get(page_id)
        return page if page and page.tenant_id == tenant_id else None

    async def update(self, page: ShowcasePage) -> ShowcasePage:
        raise NotImplementedError


class FakeInterviewTopicRepository:
    def __init__(self) -> None:
        self.topics: dict[uuid.UUID, InterviewTopic] = {}

    async def get_by_id(self, tenant_id: uuid.UUID, topic_id: uuid.UUID) -> InterviewTopic | None:
        topic = self.topics.get(topic_id)
        return topic if topic and topic.tenant_id == tenant_id else None


class FakeTargetRoleRepository:
    def __init__(self) -> None:
        self.roles: dict[uuid.UUID, TargetRole] = {}

    async def get_by_id(self, tenant_id: uuid.UUID, target_role_id: uuid.UUID) -> TargetRole | None:
        role = self.roles.get(target_role_id)
        return role if role and role.tenant_id == tenant_id else None


class FakeUserRepository:
    def __init__(self) -> None:
        self.users: dict[uuid.UUID, User] = {}

    async def get_by_id(self, tenant_id: uuid.UUID, user_id: uuid.UUID) -> User | None:
        user = self.users.get(user_id)
        return user if user and user.tenant_id == tenant_id else None


class FakeStorage:
    async def get_presigned_url(
        self,
        *,
        key: str,
        expires_in_seconds: int = 300,
        download_filename: str | None = None,
        disposition: str = "attachment",
    ) -> str:
        suffix = f"?disposition={disposition}" if download_filename else ""
        return f"https://example.test/{key}{suffix}"


class FakeCareerProfileRepository:
    def __init__(self) -> None:
        self.profiles: dict[uuid.UUID, CareerProfile] = {}

    async def create(self, profile: CareerProfile) -> CareerProfile:
        raise NotImplementedError

    async def get_by_user_id(
        self, tenant_id: uuid.UUID, user_id: uuid.UUID, target_role_id: uuid.UUID | None = None
    ) -> CareerProfile | None:
        for profile in self.profiles.values():
            if (
                profile.tenant_id == tenant_id
                and profile.user_id == user_id
                and profile.target_role_id == target_role_id
            ):
                return profile
        return None

    async def get_by_id(self, tenant_id: uuid.UUID, profile_id: uuid.UUID) -> CareerProfile | None:
        raise NotImplementedError

    async def update(self, profile: CareerProfile) -> CareerProfile:
        raise NotImplementedError


def _make_user(*, tenant_id: uuid.UUID) -> User:
    now = datetime.now(UTC)
    return User(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        org_id=None,
        email="jordan@example.com",
        salutation=None,
        first_name="Jordan",
        last_name="Rivera",
        hashed_password="x",
        status="active",
        mfa_enabled=False,
        created_at=now,
        updated_at=now,
        handle="JR",
    )


class _Fixture:
    def __init__(self) -> None:
        self.share_links = FakePublicShareLinkRepository()
        self.tenant_context = FakeTenantContextBinder()
        self.pages = FakeShowcasePageRepository()
        self.topics = FakeInterviewTopicRepository()
        self.target_roles = FakeTargetRoleRepository()
        self.users = FakeUserRepository()
        self.career_profiles = FakeCareerProfileRepository()
        self.storage = FakeStorage()
        self.service = PublicShowcaseService(
            self.share_links,
            self.tenant_context,
            self.pages,
            self.topics,  # type: ignore[arg-type]
            self.target_roles,  # type: ignore[arg-type]
            self.users,  # type: ignore[arg-type]
            self.career_profiles,
            self.storage,  # type: ignore[arg-type]
        )


class TestGetShowcasePage:
    async def test_returns_none_for_an_unknown_key(self) -> None:
        fx = _Fixture()

        assert await fx.service.get_showcase_page("nope") is None
        assert fx.tenant_context.bound == []

    async def test_returns_none_when_the_key_points_at_a_different_resource_type(self) -> None:
        fx = _Fixture()
        tenant_id, user_id, resource_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="interview_topic",
            resource_id=resource_id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        assert await fx.service.get_showcase_page("k") is None

    async def test_returns_none_when_the_page_is_now_private(self) -> None:
        fx = _Fixture()
        tenant_id, user_id, role_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        page = ShowcasePage(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            target_role_id=role_id,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=False,
        )
        fx.pages.pages[page.id] = page
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="showcase_page",
            resource_id=page.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        assert await fx.service.get_showcase_page("k") is None
        # The lookup binds tenant context before checking is_public.
        assert fx.tenant_context.bound == [tenant_id]

    async def test_returns_the_page_view_when_public(self) -> None:
        fx = _Fixture()
        tenant_id, user_id, role_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        page = ShowcasePage(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            target_role_id=role_id,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=True,
        )
        fx.pages.pages[page.id] = page
        fx.target_roles.roles[role_id] = TargetRole(
            id=role_id,
            tenant_id=tenant_id,
            user_id=user_id,
            role_name="Senior Engineer",
            tag="SE",
            created_at=datetime.now(UTC),
        )
        owner = _make_user(tenant_id=tenant_id)
        owner.salutation = "Mr."
        fx.users.users[user_id] = owner
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="showcase_page",
            resource_id=page.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        view = await fx.service.get_showcase_page("k")

        assert view is not None
        assert view.page.id == page.id
        assert view.role_name == "Senior Engineer"
        assert view.role_tag == "SE"
        assert view.owner_handle == "JR"
        assert view.owner_display_name == "Mr. Jordan Rivera"
        assert view.owner_first_name == "Jordan"
        assert view.photo_url is None  # neither profile below exists at all here
        assert view.resume_view_url is None  # no resume uploaded on this page
        assert view.resume_download_url is None

    async def _make_public_page_fixture(
        self,
    ) -> tuple["_Fixture", uuid.UUID, uuid.UUID, uuid.UUID]:
        fx = _Fixture()
        tenant_id, user_id, role_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        page = ShowcasePage(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            target_role_id=role_id,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=True,
        )
        fx.pages.pages[page.id] = page
        fx.target_roles.roles[role_id] = TargetRole(
            id=role_id,
            tenant_id=tenant_id,
            user_id=user_id,
            role_name="Senior Engineer",
            tag="SE",
            created_at=datetime.now(UTC),
        )
        fx.users.users[user_id] = _make_user(tenant_id=tenant_id)
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="showcase_page",
            resource_id=page.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )
        return fx, tenant_id, user_id, role_id

    async def test_resolves_the_target_roles_own_photo(self) -> None:
        fx, tenant_id, user_id, role_id = await self._make_public_page_fixture()
        now = datetime.now(UTC)
        profile = CareerProfile(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            current_version=1,
            headline=None,
            summary=None,
            career_readiness_score=None,
            photo_url="https://example.test/role-photo.jpg",
            core_competencies=[],
            created_at=now,
            updated_at=now,
            target_role_id=role_id,
        )
        fx.career_profiles.profiles[profile.id] = profile

        view = await fx.service.get_showcase_page("k")

        assert view is not None
        assert view.photo_url == "https://example.test/role-photo.jpg"

    async def test_falls_back_to_masters_photo_when_target_role_has_none(self) -> None:
        fx, tenant_id, user_id, role_id = await self._make_public_page_fixture()
        now = datetime.now(UTC)
        master_profile = CareerProfile(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            current_version=1,
            headline=None,
            summary=None,
            career_readiness_score=None,
            photo_url="https://example.test/master-photo.jpg",
            core_competencies=[],
            created_at=now,
            updated_at=now,
            target_role_id=None,
        )
        fx.career_profiles.profiles[master_profile.id] = master_profile

        view = await fx.service.get_showcase_page("k")

        assert view is not None
        assert view.photo_url == "https://example.test/master-photo.jpg"

    async def test_resolves_two_presigned_resume_urls_when_a_resume_is_uploaded(self) -> None:
        fx, tenant_id, user_id, role_id = await self._make_public_page_fixture()
        fx.pages.pages[
            next(iter(fx.pages.pages))
        ].resume_file_key = f"showcase-resumes/{tenant_id}/some-page-id/resume.pdf"

        view = await fx.service.get_showcase_page("k")

        assert view is not None
        assert view.resume_view_url is not None
        assert view.resume_view_url.startswith(
            f"https://example.test/showcase-resumes/{tenant_id}/some-page-id/resume.pdf"
        )
        assert "disposition=inline" in view.resume_view_url
        assert view.resume_download_url is not None
        assert view.resume_download_url.startswith(
            f"https://example.test/showcase-resumes/{tenant_id}/some-page-id/resume.pdf"
        )
        assert "disposition=attachment" in view.resume_download_url

    async def test_resolves_a_share_key_for_a_public_linked_article(self) -> None:
        fx = _Fixture()
        tenant_id, user_id, role_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        topic = InterviewTopic(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            name="System Design",
            scope_target_role_ids=[None],
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=True,
        )
        fx.topics.topics[topic.id] = topic
        fx.share_links.by_key["article-key"] = PublicShareLink(
            share_key="article-key",
            tenant_id=tenant_id,
            resource_type="interview_topic",
            resource_id=topic.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )
        page = ShowcasePage(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            target_role_id=role_id,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=True,
            blocks=[
                ShowcaseBlock(
                    id=uuid.uuid4(),
                    columns=[
                        ShowcaseColumn(
                            id=uuid.uuid4(),
                            type="article_link",
                            label="Read more",
                            article_topic_id=topic.id,
                        )
                    ],
                )
            ],
        )
        fx.pages.pages[page.id] = page
        fx.target_roles.roles[role_id] = TargetRole(
            id=role_id,
            tenant_id=tenant_id,
            user_id=user_id,
            role_name="Senior Engineer",
            tag="SE",
            created_at=datetime.now(UTC),
        )
        fx.users.users[user_id] = _make_user(tenant_id=tenant_id)
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="showcase_page",
            resource_id=page.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        view = await fx.service.get_showcase_page("k")

        assert view is not None
        assert view.article_share_keys == {topic.id: "article-key"}

    async def test_omits_the_entry_for_a_now_private_linked_article(self) -> None:
        fx = _Fixture()
        tenant_id, user_id, role_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        topic = InterviewTopic(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            name="System Design",
            scope_target_role_ids=[None],
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=False,
        )
        fx.topics.topics[topic.id] = topic
        page = ShowcasePage(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            target_role_id=role_id,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=True,
            blocks=[
                ShowcaseBlock(
                    id=uuid.uuid4(),
                    columns=[
                        ShowcaseColumn(
                            id=uuid.uuid4(),
                            type="article_link",
                            label="Read more",
                            article_topic_id=topic.id,
                        )
                    ],
                )
            ],
        )
        fx.pages.pages[page.id] = page
        fx.target_roles.roles[role_id] = TargetRole(
            id=role_id,
            tenant_id=tenant_id,
            user_id=user_id,
            role_name="Senior Engineer",
            tag="SE",
            created_at=datetime.now(UTC),
        )
        fx.users.users[user_id] = _make_user(tenant_id=tenant_id)
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="showcase_page",
            resource_id=page.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        view = await fx.service.get_showcase_page("k")

        assert view is not None
        assert view.article_share_keys == {}

    async def test_returns_none_when_the_owning_target_role_is_gone(self) -> None:
        fx = _Fixture()
        tenant_id, user_id, role_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        page = ShowcasePage(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            target_role_id=role_id,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=True,
        )
        fx.pages.pages[page.id] = page
        fx.users.users[user_id] = _make_user(tenant_id=tenant_id)
        # Deliberately no target role registered.
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="showcase_page",
            resource_id=page.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        assert await fx.service.get_showcase_page("k") is None


class TestGetArticle:
    async def test_returns_none_for_an_unknown_key(self) -> None:
        fx = _Fixture()

        assert await fx.service.get_article("nope") is None

    async def test_returns_none_when_the_topic_is_now_private(self) -> None:
        fx = _Fixture()
        tenant_id, user_id = uuid.uuid4(), uuid.uuid4()
        topic = InterviewTopic(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            name="System Design",
            scope_target_role_ids=[None],
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=False,
        )
        fx.topics.topics[topic.id] = topic
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="interview_topic",
            resource_id=topic.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        assert await fx.service.get_article("k") is None

    async def test_returns_the_article_view_when_public(self) -> None:
        fx = _Fixture()
        tenant_id, user_id = uuid.uuid4(), uuid.uuid4()
        image_column = ArticleColumn(
            id=uuid.uuid4(), type="image", label="Photo", image_key="interview-topics/x.jpg"
        )
        diagram_column_id, diagram_image_id = uuid.uuid4(), uuid.uuid4()
        diagram_column = ArticleColumn(
            id=diagram_column_id,
            type="diagram",
            label="Infographic",
            diagram_data={
                "version": 1,
                "shapes": [
                    {
                        "id": str(diagram_image_id),
                        "kind": "image",
                        "x": 20,
                        "y": 20,
                        "width": 220,
                        "height": 150,
                        "image_key": "interview-topics/x/diagram-image.png",
                    }
                ],
                "connectors": [],
                "lines": [],
            },
        )
        topic = InterviewTopic(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id=user_id,
            name="System Design",
            blocks=[
                ArticleBlock(
                    id=uuid.uuid4(),
                    columns=[
                        ArticleColumn(id=uuid.uuid4(), type="rich_text", label="Notes", html="<p>Notes</p>")
                    ],
                ),
                ArticleBlock(id=uuid.uuid4(), columns=[image_column]),
                ArticleBlock(id=uuid.uuid4(), columns=[diagram_column]),
            ],
            scope_target_role_ids=[None],
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
            is_public=True,
        )
        fx.topics.topics[topic.id] = topic
        fx.users.users[user_id] = _make_user(tenant_id=tenant_id)
        fx.share_links.by_key["k"] = PublicShareLink(
            share_key="k",
            tenant_id=tenant_id,
            resource_type="interview_topic",
            resource_id=topic.id,
            user_id=user_id,
            created_at=datetime.now(UTC),
        )

        view = await fx.service.get_article("k")

        assert view is not None
        assert view.topic.name == "System Design"
        assert view.owner_handle == "JR"
        assert view.image_urls[image_column.id] == "https://example.test/interview-topics/x.jpg"
        assert view.diagram_image_urls[(diagram_column_id, diagram_image_id)] == (
            "https://example.test/interview-topics/x/diagram-image.png"
        )
