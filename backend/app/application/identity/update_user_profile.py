"""Update the current user's own profile (salutation/first/last name/
phone number/country/language/structured address).

Self-service only — a user updates their own record, identified by the
already-verified identity claims the API-layer auth dependency resolved
(see app/api/dependencies.py's get_current_identity), the same trust
boundary GetCurrentUserService relies on.
"""

from __future__ import annotations

import re
from uuid import UUID

import phonenumbers

from app.application.identity.dto import CurrentUserResult
from app.core.exceptions import NotFoundError, ValidationError
from app.domain.identity.personal_accounts import is_personal_subdomain
from app.domain.identity.repositories import (
    PersonalPhoneLoginRepository,
    RoleRepository,
    TenantRepository,
    UserRepository,
)
from app.domain.platform_admin.repositories import PlatformAdminRepository


#: Alphanumeric + hyphen/underscore only, 2-32 chars — it's a URL path
#: segment (simpleleanagile.com/{handle}/{role_tag}/{key}), so anything that
#: needs percent-encoding is rejected outright rather than silently
#: encoded somewhere downstream.
_HANDLE_RE = re.compile(r"^[A-Za-z0-9_-]{2,32}$")


def _to_e164(phone_number: str | None, country: str | None) -> str | None:
    """Best-effort E.164 normalization for phone login lookup — returns
    None (never raises) for anything unparseable/invalid, since the
    general profile phone_number field stays permissive free text (see
    the comment above its assignment below); a number that doesn't
    normalize just means phone login isn't available for this user yet,
    not a rejected profile save.
    """
    if not phone_number:
        return None
    try:
        parsed = phonenumbers.parse(phone_number, country)
    except phonenumbers.NumberParseException:
        return None
    if not phonenumbers.is_valid_number(parsed):
        return None
    return str(phonenumbers.format_number(parsed, phonenumbers.PhoneNumberFormat.E164))


class UpdateUserProfileService:
    def __init__(
        self,
        users: UserRepository,
        roles: RoleRepository,
        tenants: TenantRepository,
        personal_phone_logins: PersonalPhoneLoginRepository,
        platform_admins: PlatformAdminRepository,
    ) -> None:
        self._users = users
        self._roles = roles
        self._tenants = tenants
        self._personal_phone_logins = personal_phone_logins
        self._platform_admins = platform_admins

    async def execute(
        self,
        *,
        tenant_id: UUID,
        user_id: UUID,
        salutation: str | None,
        first_name: str,
        last_name: str,
        phone_number: str | None,
        country: str | None,
        language: str | None,
        address_line1: str | None,
        address_line2: str | None,
        city: str | None,
        state: str | None,
        postal_code: str | None,
        visa_status: str | None,
        linkedin_url: str | None,
        other_professional_url: str | None,
        # Defaulted (unlike every other param above) so the large
        # existing test suite for this method — written before these two
        # fields existed — doesn't need every one of its ~30 call sites
        # touched just to pass through a value it isn't exercising.
        middle_name: str | None = None,
        handle: str | None = None,
    ) -> CurrentUserResult:
        user = await self._users.get_by_id(tenant_id, user_id)
        if user is None or not user.is_active:
            raise NotFoundError("User not found.", code="USER_NOT_FOUND")

        trimmed_first = first_name.strip()
        trimmed_last = last_name.strip()
        if not trimmed_first or not trimmed_last:
            raise ValidationError(
                "First and last name are required.", code="NAME_REQUIRED"
            )

        trimmed_country = country.strip().upper() if country and country.strip() else None
        if trimmed_country is not None and (
            len(trimmed_country) != 2 or not trimmed_country.isalpha()
        ):
            raise ValidationError(
                "Country must be a 2-letter code (e.g. US, GB, IN).", code="INVALID_COUNTRY"
            )

        user.salutation = salutation.strip() if salutation and salutation.strip() else None
        user.first_name = trimmed_first
        user.last_name = trimmed_last
        # Deliberately no format validation (E.164, digit-count, etc.) —
        # free text, trimmed, blank-to-None, same permissive treatment as
        # salutation. Users worldwide enter phone numbers in wildly
        # different formats; rejecting on format would reject valid ones.
        # The frontend formats/validates against the selected country
        # using libphonenumber-js before it ever reaches here.
        user.phone_number = phone_number.strip() if phone_number and phone_number.strip() else None
        user.phone_number_e164 = _to_e164(user.phone_number, trimmed_country)
        user.country = trimmed_country
        user.language = language.strip() if language and language.strip() else None
        user.address_line1 = (
            address_line1.strip() if address_line1 and address_line1.strip() else None
        )
        user.address_line2 = (
            address_line2.strip() if address_line2 and address_line2.strip() else None
        )
        user.city = city.strip() if city and city.strip() else None
        user.state = state.strip() if state and state.strip() else None
        user.postal_code = postal_code.strip() if postal_code and postal_code.strip() else None
        # Same permissive "frontend dropdown/format constrains it, backend
        # just stores the string" treatment as country/language above —
        # visa_status's fixed value set lives entirely in the frontend
        # dropdown (frontend/src/lib/visa-status-options.ts), and the two
        # URLs get no format validation, same as credential_url elsewhere
        # in this codebase.
        user.visa_status = visa_status.strip() if visa_status and visa_status.strip() else None
        user.linkedin_url = linkedin_url.strip() if linkedin_url and linkedin_url.strip() else None
        user.other_professional_url = (
            other_professional_url.strip()
            if other_professional_url and other_professional_url.strip()
            else None
        )
        user.middle_name = middle_name.strip() if middle_name and middle_name.strip() else None

        # handle is validated/saved separately from the rest of this
        # method's fields — it needs its own collision-safe write path
        # (UserRepository.set_handle) rather than the plain field-copy
        # `update()` below, since a duplicate can only ever be detected by
        # attempting the write and catching the resulting constraint
        # violation (see set_handle's own docstring for why a proactive
        # cross-tenant SELECT can't do this under RLS). Only actually
        # attempted when the value is genuinely changing, so re-saving
        # the rest of the profile form doesn't re-run this on every save.
        trimmed_handle = handle.strip() if handle and handle.strip() else None
        if trimmed_handle is not None:
            if not _HANDLE_RE.match(trimmed_handle):
                raise ValidationError(
                    "Handle must be 2-32 letters, numbers, hyphens, or underscores.",
                    code="INVALID_HANDLE",
                )
            if trimmed_handle.lower() != (user.handle or "").lower():
                if not await self._users.set_handle(
                    tenant_id=tenant_id, user_id=user_id, handle=trimmed_handle
                ):
                    raise ValidationError(
                        "That handle is already taken.", code="HANDLE_TAKEN"
                    )
                user.handle = trimmed_handle

        updated = await self._users.update(user)

        # platform_admins.full_name is a snapshot (see its own module
        # docstring), taken at grant time and otherwise only refreshed
        # when the grant itself is edited — so without this, a platform
        # admin's name/salutation change here would silently go stale on
        # the Platform Admin admins list until someone happened to
        # re-save their permission level. Cheap to check unconditionally:
        # this table holds a handful of rows platform-wide, not one per
        # tenant.
        existing_grant = await self._platform_admins.get_for_user(tenant_id, user_id)
        if existing_grant is not None:
            await self._platform_admins.upsert(
                tenant_id=existing_grant.tenant_id,
                user_id=existing_grant.user_id,
                email=existing_grant.email,
                full_name=updated.display_name or updated.email,
                subdomain=existing_grant.subdomain,
                permission_codes=existing_grant.permission_codes,
                granted_by_user_id=existing_grant.granted_by_user_id,
            )

        # Phone login for Personal accounts needs a cross-tenant lookup
        # (personal_phone_logins) to resolve which tenant a phone number
        # belongs to before any tenant context exists — see
        # AuthenticateUserService.execute_phone. Enterprise numbers stay
        # purely tenant-scoped, untouched here, since the same E.164
        # number can legitimately exist under two different Enterprise
        # tenants (users.phone_number_e164 is unique per tenant, not
        # globally).
        tenant = await self._tenants.get_by_id(tenant_id)
        if tenant is not None and is_personal_subdomain(tenant.subdomain):
            if updated.phone_number_e164:
                await self._personal_phone_logins.upsert(
                    phone_e164=updated.phone_number_e164,
                    tenant_id=tenant_id,
                    user_id=user_id,
                )
            else:
                await self._personal_phone_logins.delete_for_user(user_id)

        roles = await self._roles.list_for_user(tenant_id, user_id)

        return CurrentUserResult(
            user_id=updated.id,
            tenant_id=updated.tenant_id,
            org_id=updated.org_id,
            email=updated.email,
            full_name=updated.display_name,
            salutation=updated.salutation,
            first_name=updated.first_name,
            last_name=updated.last_name,
            phone_number=updated.phone_number,
            country=updated.country,
            language=updated.language,
            address_line1=updated.address_line1,
            address_line2=updated.address_line2,
            city=updated.city,
            state=updated.state,
            postal_code=updated.postal_code,
            visa_status=updated.visa_status,
            linkedin_url=updated.linkedin_url,
            other_professional_url=updated.other_professional_url,
            middle_name=updated.middle_name,
            handle=updated.handle,
            roles=tuple(role.name for role in roles),
        )
