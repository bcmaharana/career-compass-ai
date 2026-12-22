# Career Compass AI — Project Context for Claude Code

This file is read automatically at the start of every Claude Code session.
It exists so context isn't lost between sessions — the "why," the
gotchas, and the conventions that aren't obvious from the code alone.
**Read `docs/architecture/`, `docs/adr/`, and `docs/runbooks/` for full
detail** — this file is a map to those, plus the things worth knowing
before touching anything.

## What this is

Career Compass AI: an enterprise, multi-tenant, AI-native career
intelligence SaaS platform. Individuals build a living career profile;
organizations run workforce development on top of it; AI is a governed
platform capability, not a bolted-on feature. Full vision in
`docs/architecture/system-overview.md`.

## Stack

- **Backend**: Python 3.12, FastAPI (async), SQLAlchemy 2.0 (async),
  Alembic, PostgreSQL 16 (pgvector-enabled), Redis, MinIO (S3-compatible)
- **Frontend**: React 18 + TypeScript, Vite, Tailwind CSS, shadcn/ui
  conventions, TanStack Query, Zustand, React Router
- **Infra**: Docker Compose (`infra/docker-compose.yml`) — this is the
  **primary** way the user runs everything now, not native processes.
  See "Environment" below.
- **Auth**: JWT (HS256), Argon2id password hashing, sliding-session
  refresh (see below)

## Architecture — non-negotiable layering

```
API (routers)  →  Application Services  →  Domain Services  →  Repository Interfaces  →  Adapters
```

- **`app/api/`**: thin routers only. Parse input, call one application
  service, map result to a response schema. Zero business logic.
- **`app/application/`**: use-case orchestration. No FastAPI, no
  SQLAlchemy imports.
- **`app/domain/`**: pure business logic. Zero framework imports —
  plain dataclasses only. This is what's unit-tested without a database.
- **`app/adapters/`**: the *only* place SQLAlchemy models, boto3, or any
  infra SDK is imported. `app/adapters/db/models/` and
  `app/adapters/db/repositories/` are split **per domain** (identity.py,
  career_profile.py, etc.) — add a new file per domain, don't grow an
  existing one.
- **`app/core/`**: config, security primitives, logging, the
  domain-safe exception hierarchy, cross-cutting interfaces
  (`IdentityProviderInterface`, etc.).

Every new domain follows this same shape:
`domain/<name>/entities.py` (dataclasses) →
`domain/<name>/repositories.py` (Protocol ports) →
`application/<name>/*_service.py` (one service class per entity,
methods for each use case — not one-class-per-verb like Identity's
`RegisterTenantService` pattern, which is reserved for genuinely
distinct multi-step workflows) →
`adapters/db/models/<name>.py` + `adapters/db/repositories/<name>.py` →
`api/v1/<name>/schemas.py` + `router.py`.

## Multi-tenancy — Row-Level Security

Shared DB, shared schema, `tenant_id` on every tenant-owned table,
enforced by Postgres RLS — **not just application-level filtering**.
Full design in `docs/architecture/multi-tenancy-design.md`. Three things
that will bite you if forgotten (each was a real bug caught by testing,
not review):

1. **`FORCE ROW LEVEL SECURITY` is required**, not just `ENABLE` —
   otherwise the table owner (the app's own DB role) silently bypasses
   RLS entirely.
2. **Use `current_setting('app.tenant_id', true)`** (the `missing_ok=true`
   form) in every RLS policy — the plain form raises "unrecognized
   configuration parameter" for any session that's never touched the
   variable (seed scripts, admin tools, fresh pooled connections), not
   just an empty-string comparison.
3. **Use `set_config('app.tenant_id', :value, true)`**, never
   `SET LOCAL app.tenant_id = :value` — Postgres's `SET LOCAL` does not
   accept bound/parameterized values at all; it only works with a
   literal, and fails at the point psycopg tries to send it as a
   parameterized statement.
4. **Migrations that backfill data across all tenants must temporarily
   `DISABLE ROW LEVEL SECURITY`** on the affected tables, then
   re-`ENABLE`+`FORCE` it — Alembic runs with no `app.tenant_id` context
   set, so RLS silently blocks the migration's own UPDATE otherwise,
   leaving every row at whatever default was specified.

Reference-data tables (`permissions`, `roles` with `tenant_id IS NULL`)
are the deliberate exceptions — not every table gets RLS.

## Reordering pattern (used by Experience, Education, Certifications,
Career Goals, Highlights, Achievements, Recommendations)

Every orderable entity has a `display_order` integer column and a
`move(direction: "up"|"down")` operation. The swap logic is centralized
in `app/adapters/db/reorder.py` (`move_item`, `next_display_order`) —
every repository's `move()` delegates to it rather than reimplementing
the swap. New orderable entities should follow this same pattern, not
invent a new one.

## AI Platform (scaffolded, not yet wired to a real feature)

`app/ai_platform/` has interfaces and in-memory reference
implementations for `LLMProviderInterface`, prompt registry, model
registry, and invocation logging — built in Phase 0 specifically so
nothing gets written against a temporary shortcut before the real
Anthropic provider is wired in (Phase 4 per the original roadmap). See
`docs/architecture/ai-platform-architecture.md` and
`docs/adr/ADR-004-ai-governance-strategy.md`. Every AI-generated
recommendation is designed to carry `confidence_score`,
`reasoning_metadata`, and `source_data_ref` for explainability, and
tenants can require human review before an AI output reaches an end
user — this is a data-model decision made early, not an afterthought.

## Auth: sliding session

JWT access tokens (60 min). No refresh-token endpoint exists — instead,
`app/api/dependencies.py`'s `get_current_identity` reissues a fresh
token via an `X-Refreshed-Token` response header once the current token
is past the halfway point of its lifetime. The frontend's `apiClient`
(`frontend/src/api/client.ts`) checks for that header on every response
and silently swaps the token in. Active use keeps extending the
session; genuine idle time still expires it. See
`tests/unit/test_token_refresh.py` for the exact mechanics.

**Any field added to `IdentityClaims` must be threaded through four
places, or it silently vanishes on the next token refresh** — this has
been the actual bug three separate times (`first_name`/`last_name`,
`last_login_at`, `salutation`): `verify_access_token()` (decode with a
`.get()` fallback, since already-issued tokens predate the new claim),
`authenticate_with_credentials()` (encode on login),
`issue_access_token()`'s `extra_claims` (encode into the token), and
`_refresh_token_if_stale()` in `app/api/dependencies.py` (the
sliding-session refresh path — easiest one to forget, since nothing
fails loudly when it's missed, the claim just quietly drops out of any
token minted after the halfway-life refresh).

## Testing philosophy

- `tests/unit/`: fast, no infrastructure, fake in-memory repositories
  implementing the same Protocol as the real one. **Fakes must return
  copies on fetch, not live object references** — a fake that returns
  the same object every call caused a real, hard-to-spot test bug where
  two sequential updates appeared to collapse into one (see
  `tests/unit/test_career_profile_service.py`'s `FakeCareerProfileRepository`
  docstring for the full story).
- `tests/integration/`: real Postgres (`career_compass_test` DB),
  real HTTP calls via httpx against the actual FastAPI app — exercises
  RLS, ownership checks, and cross-tenant isolation for real, not mocked.
- Every RLS/migration claim in this codebase has been verified by
  actually inserting cross-tenant test data and checking results, not
  just by reading the SQL. Keep that standard — reason about correctness,
  then verify it against a real database before calling something fixed.
- mypy is **hybrid strict**: `--strict` everywhere except
  `app.adapters.db.*` (SQLAlchemy's declarative class typing doesn't
  play well with strict Protocols — this is a documented, narrow
  exception, not a general escape hatch). See `backend/pyproject.toml`.

## Environment — Docker is the source of truth now

The user runs the **backend via Docker Compose**, not native `uvicorn`,
after working through several rounds of environment issues. PowerShell
scripts at the repo root handle the common flows:

- **`start-dev.ps1`** — brings up Postgres/Redis/MinIO/backend, applies
  migrations, seeds platform defaults, launches the frontend dev server
  in a new window. **Auto-run on every login**, not just manually: a
  Windows Scheduled Task (`CareerCompassDevStart`, `schtasks`/Task
  Scheduler — not something `docker-compose.yml` itself controls) fires
  it ~2 minutes after logon, since Docker Desktop is also registered to
  auto-launch at login and needs that head start. Still safe/idempotent
  to run by hand too (e.g. after a manual `stop-dev.ps1`, or a Docker
  restart that doesn't involve a full reboot).
- **`stop-dev.ps1`** — the reverse: `docker compose down` on the dev
  stack (named volumes, so data survives), kills the frontend dev
  server on port 5173, and still contains legacy Ollama shutdown logic.
  Ollama chat/embedding support was retired on 2026-09-08, so no current
  Career Compass feature needs this host process. Its guard for
  `compass-backend-prod` only protects the old laptop production stack;
  Oracle production does not use this host's Ollama service.
- **Legacy laptop production stack (`start-prod.ps1` / `stop-prod.ps1`)**
  — these still control the laptop's `compass-*-prod` Docker Compose
  stack and its named data volumes. They were the production controls
  before the Career Compass AI cutover to Oracle Cloud. As of
  2026-10-05, the live Career Compass AI production app is on the Oracle
  VM at `career.simpleleanagile.com`; do not use `start-prod.ps1` for routine
  production deploys. Keep the old stack only for any explicitly needed
  cold-rollback operation. The scheduled task, restart, confirmation,
  and volume-preservation details below describe that legacy laptop
  stack, not the current production deployment. The Oracle deployment
  procedure is in `docs/runbooks/oracle-migration.md` under "Ongoing
  application deployments".

The production frontend's Core Grid navigation and federated sign-in
destination are defined by `frontend/src/lib/platform.ts`, which uses
`https://simpleleanagile.com` for production builds regardless of a
stale `VITE_PLATFORM_BASE_URL`. Public article, showcase, certificate,
and skill share links use the canonical
`https://career.simpleleanagile.com` host in production builds;
`VITE_PUBLIC_APP_BASE_URL` is only a local-development override.

The `CareerCompassDevStart` and legacy `CareerCompassProdStart`
scheduled tasks hardcode this repo's absolute path in their Action
(script path + working directory); if the repo moves, update both via
`Set-ScheduledTask -TaskName "CareerCompassDevStart"` and
`Set-ScheduledTask -TaskName "CareerCompassProdStart"`. They were
updated when the repo moved on 2026-08-24 from
`C:\Users\bcmah\workspace\career-compass-ai` to
`C:\Users\bcmah\workspace\enterprise\career-compass-ai`. Creating a
new scheduled task (rather than editing an existing one) needs an
elevated/admin PowerShell session; a non-elevated session can modify
tasks it already owns but receives "Access is denied" when registering
a new one.
- **`sync-dependencies.ps1`** — run whenever `pyproject.toml` or
  `package.json` gains a new dependency. Rebuilds the backend Docker
  image, syncs the native venv (for editor/ruff/mypy support), runs
  `npm install`.

**If you edit any `.ps1` script: ASCII only, no em-dashes or smart
quotes.** Windows PowerShell 5.1 misreads non-ASCII characters without a
BOM and throws confusing parse errors ("missing closing paren") that
have nothing to do with the actual code. This has happened once already.

Known environment gotchas already solved, don't reintroduce:

- **`DATABASE_URL`** inside the Docker backend container must use the
  service name (`postgres`), never `localhost` — `localhost` inside a
  container means the container itself.
- **Object storage has two different addresses**: `OBJECT_STORAGE_ENDPOINT`
  (what the *backend* uses to reach MinIO — `http://minio:9000` in
  Docker) vs `OBJECT_STORAGE_PUBLIC_URL` (what the *browser* uses to
  load an uploaded file — `http://localhost:9000`, since the browser
  never resolves Docker service names). Using one value for both breaks
  one side or the other.
- **boto3's S3 client requires `region_name`** even against MinIO (which
  ignores the value) — omitting it isn't an error at client-construction
  time, only surfaces later.
- **Dockerfile build order matters**: source must be `COPY`'d before
  `pip install .` runs, or setuptools finds zero local packages to
  install (dependencies still install fine, masking the issue until
  something tries to `import app` outside of uvicorn's own
  cwd-based import resolution — e.g. running a plain script directly).
- **Photo URLs need cache-busting** on re-upload — the storage *key* is
  stable per profile (so old photos don't accumulate), but that means a
  stable URL too, which the browser's image cache won't re-fetch unless
  the URL string itself changes. A timestamp query param is appended at
  upload time.
- **API responses set `Cache-Control: no-store`**, and the frontend's
  fetch wrapper sets `cache: "no-store"` — this is a fully dynamic,
  per-tenant API; nothing it returns should ever be cached by a browser
  or intermediary.
- **`infra/docker-compose.yml` only bind-mounts `backend/app` and
  `backend/scripts`** into the backend container — `backend/alembic` is
  not mounted. A migration generated via
  `docker compose exec backend alembic revision` (or hand-edited on the
  host afterward) exists only inside the container until explicitly
  `docker cp`'d in. Running `alembic upgrade head` against a host-only
  edit silently runs the container's stale copy, stamps the revision as
  applied, and changes nothing — no error is raised. Always `docker cp`
  the finished migration file into the container before upgrading; if a
  no-op already got stamped, `alembic stamp <previous-revision>` then
  re-run `upgrade head`.
- **`Request.is_disconnected()` cannot be trusted to detect a client
  abort in this dev setup.** Verified live (2026-08-04, Resume
  Intelligence's cancel-button investigation): Starlette's
  implementation is a non-blocking peek at whatever the ASGI server has
  already pushed onto the receive queue, not an active socket probe —
  and through Docker Desktop's Windows networking, that disconnect
  message reliably never arrived for either a forced `curl --max-time`
  timeout or a .NET `HttpClient` cancellation token; a long-running
  handler kept running to completion regardless of the client having
  genuinely given up minutes earlier. Don't build a "cancel a
  long-running request" feature around this pattern without testing it
  live against this actual dev stack first — it may well work fine
  behind a real reverse-proxy production deployment, but has been
  confirmed not to here.
- **Prod runs on this laptop, and closing the lid used to take the
  site down.** Verified live (2026-08-15): this machine only supports
  Modern Standby (`powercfg /a` → `Standby (S0 Low Power Idle) Network
  Connected`, no S1/S2/S3), so a lid close is a real suspend, not just
  a screen-off. Docker's WSL2 networking and the Cloudflare Tunnel's
  long-lived connection don't reliably survive that suspend/resume
  cycle — Event Viewer showed the old `Cloudflared` Windows Service
  crash-looping 1,118 times in ~2 minutes around a lid-close/reopen on
  2026-08-11. The tunnel now actually runs via a Scheduled Task
  (`CloudflaredTunnel`, `cloudflared.exe tunnel run career-compass`),
  whose only trigger was "at logon" — re-opening the lid and unlocking
  isn't a fresh logon, so if the tunnel process died during a
  sleep/resume cycle nothing brought it back until a real sign-out/
  reboot. Fixed with three changes, confirmed live (including a real
  lid close/reopen test that kept the same cloudflared PID alive
  throughout): (1) lid-close action set to "Do nothing" on **both** AC
  and DC power (`powercfg /setacvalueindex` /
  `/setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0`) — closing
  the lid never triggers suspend by itself now, on battery or plugged
  in; (2) since DC lid action alone would let the battery run down
  fully while "asleep-but-not-sleeping," the DC low-battery threshold
  was lowered to 20% with its action set to Sleep
  (`SUB_BATTERY BATLEVELLOW` / `BATACTIONLOW`, `/setdcvalueindex`) —
  this triggers on battery percentage regardless of lid position, not
  "lid closed AND ≤20%" specifically (Windows has no such compound
  condition), which is the closest built-in equivalent to "stay up
  unless battery is low." The existing critical-battery failsafe
  (2% → Hibernate) was left untouched underneath as a second safety
  net. (3) a 5-minute repeating watchdog trigger added to
  `CloudflaredTunnel` alongside its existing logon trigger — safe
  because the task's `MultipleInstancesPolicy` is `IgnoreNew`, so it
  only actually restarts cloudflared if the previous instance already
  died. The old, now-unused `Cloudflared` Windows Service was disabled
  (`Set-Service -Name Cloudflared -StartupType Disabled`) to stop it
  confusing future debugging — the Scheduled Task is what's real.
  Note: `powercfg /q` reliably fails to print `LIDACTION`'s detail on
  this machine for unknown reasons (just prints the scheme header,
  exit code 0, no error) even though the setting exists and setting it
  works fine — verify via the registry instead
  (`HKLM:\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes\<active-scheme-guid>\4f971e89-eebd-4455-a8de-9e59040e7347\5ca83367-6e45-459f-a27b-476b1d01c936`,
  `ACSettingIndex`/`DCSettingIndex`, `0` = Do nothing), not `powercfg /q`.

## Frontend conventions

- **No React state should reactively re-sync from a TanStack Query
  result while a user has unsaved local edits in progress.** A `useEffect`
  keyed on query data looked harmless but caused a real bug: any
  background refetch (even from an unrelated mutation elsewhere on the
  same page) silently overwrote in-progress form edits before the user
  had saved them. Local form state should be initialized once,
  explicitly, at the moment an edit UI opens (see `ProfileHeader.tsx`'s
  `openEdit()`) — never kept in sync reactively afterward.
- **Mutations should write confirmed server responses directly into the
  query cache** (`setQueryData`) rather than only `invalidateQueries` —
  invalidate-and-refetch leaves a window where stale data is still
  displayed, and (per the point above) can race against in-progress edits.
- Design tokens, typography (Sora/Inter/IBM Plex Mono), and the
  dependency list are intentionally minimal — no Radix, no heavy UI
  kit. The `Dialog` component is hand-rolled; it does **not** close on
  backdrop click (only Escape/explicit close), because a `<textarea>`'s
  native resize-handle drag can end outside the dialog bounds and
  trigger a false "outside click."
- Dates are stored/transmitted as ISO strings; displayed via
  `frontend/src/lib/date-format.ts` (`dd-mmm-yyyy`). Native
  `<input type="date">` still uses the browser's own format for editing
  — that's a platform limitation, not a bug.
- A tag-style input (see Core Competencies) must commit pending
  uncommitted text on **both** Enter/comma **and** on Save/blur — a real
  bug shipped where typing a value and clicking Save directly (without
  pressing Enter first) silently dropped it, caught only via a browser
  DevTools Network-tab capture showing the empty array actually being sent.
- **Rainbow accent design language** (replaced the earlier single plum
  accent color, applied to nearly every interactive/branded element:
  buttons, active nav states, borders, icons, gradient text): the
  literal gradient class string
  `bg-[linear-gradient(90deg,#a855f7_12.5%,#3b82f6_37.5%,#22c55e_58.33%,#fdba74_75%,#fca5a5_91.67%)]`
  is duplicated across every file that uses it, not extracted into a
  shared JS constant — Tailwind's JIT scanner needs a statically
  analyzable literal class string per file, so a template-literal
  constant silently fails to compile. An SVG stroke can't pick up a
  Tailwind background gradient via `currentColor`, so icon strokes use
  a hidden `<svg><defs><linearGradient id="rainbow-accent-gradient">`
  (one per independently-rendered React tree — `AppShell` has one,
  `LoginPage` needs its own since it renders outside `AppShell`'s route
  tree) plus `<Icon color="url(#rainbow-accent-gradient)" />`. A
  gradient *border* on a rounded element can't use CSS `border-image`
  (it ignores `border-radius`, producing square corners) — use the
  nested-div padding trick instead: an outer `rounded-lg bg-[gradient]
  p-{N}` wrapping an inner `border-0` element, where `p-{N}` sets the
  visual border width.
- **Left Nav vs Right Nav split**: Left Nav (`AppShell.tsx`) is a fixed
  set of top-level items regardless of route — 4 through Phase 4.5,
  5 as of the Phase 5 redesign (Resume Intelligence was added as an
  explicit, one-off carve-out to this rule, not a reversal of it; see
  that phase's status entry for why). Right Nav
  (`RightNav.tsx`) is the one that changes per page — plain structural
  placeholder by default, the Career Profile page's target-roles widget
  on `/profile`, or the Settings sub-nav (`SETTINGS_NAV_ITEMS` from
  `frontend/src/lib/nav-items.ts`) under `/settings/*` — with
  Settings/Sign-out pinned to its bottom box regardless of section.
  Route-to-section matching goes through `matchNavItem()`/
  `isSettingsRoute()` in that same file, not ad hoc `pathname` checks.
- **Country-aware phone formatting**: `libphonenumber-js`'s
  `AsYouType(countryCode)` reformats the phone input live, both as the
  user types and whenever the Country `<select>` changes (see
  `SettingsProfilePage.tsx`'s `formatPhoneForCountry`). It only applies
  a pattern once the digits match a plausible national format for that
  country (e.g. a GB number needs the leading trunk `0`) — an
  unrecognized sequence passes through as plain digits, which is
  expected library behavior, not a bug.
- **Structured, country-aware address fields**: `address_line1`,
  `address_line2`, `city`, `state`, `postal_code` are separate columns
  (see `User` entity), not one free-text field — the frontend chooses
  labels/layout/order based on the selected `country` (US: State + ZIP
  side by side; everywhere else: Postal code + State/Province
  (optional)), the same "backend stores atomic components, frontend
  decides country-specific presentation" split used for phone
  formatting. Country and language display names come from the
  built-in `Intl.DisplayNames` API (`frontend/src/lib/locale-options.ts`)
  rather than a bundled name list.
- **Never call `.mutate()` synchronously inside a bare mount `useEffect`
  for a "fire once automatically" page** (e.g. an emailed-link landing
  page like `VerifyEmailPage.tsx`). Verified live (2026-08-10): React
  18 StrictMode's dev-only double effect invocation (mount → cleanup →
  remount, all synchronous within the same commit) tears down and
  rebuilds `useMutation`'s internal subscription *while* that first
  `mutate()` call's async request is still in flight. The request
  genuinely completes — confirmed via a real network response arriving
  with the correct body — but its `onSuccess`/`onError`/`onSettled`
  never fire and the component never re-renders, so the UI hangs on its
  loading state forever. This is dev-only (StrictMode's double-invoke
  is stripped in production builds) but this app's frontend is always
  run via `npm run dev`, so it's a real, reproducible bug in the
  environment that matters here, not a false alarm. Fix: defer the
  `mutate()` call a tick past the synchronous double-invoke window
  (`setTimeout(fn, 0)` inside the effect, cleared on cleanup) so it only
  ever fires once StrictMode's synthetic first pass has already been
  torn down and the second, stable pass's subscription is the one still
  standing — see `VerifyEmailPage.tsx`'s `useEffect` for the exact
  pattern (the `hasSubmitted` single-use-token guard now lives inside
  the deferred callback, not the effect body, so StrictMode's cancelled
  first pass never marks it submitted). Root-caused by instrumenting the
  mutation's raw promise directly (bypassing react-query) to prove the
  network layer wasn't at fault, then bisecting by toggling
  `<React.StrictMode>` off in `main.tsx` to confirm it was the actual
  variable — not by reasoning about React Query internals from source.

## Current status (as of this handoff)

- **Phase 0** — repo foundation, FastAPI skeleton, health check, testing
  harness, AI Platform interfaces: done.
- **Phase 0.2** — frontend foundation, design system, routing, typed API
  client, auth placeholder: done.
- **Phase 1** — Tenant/Organization/User/Role/Permission, RLS, JWT auth
  (`InternalJWTProvider`), RBAC (`require_permission`), audit logging,
  feature flags: done. 
- **Phase 2** — Career Profile Core, expanded well beyond the original
  scope based on user feedback: CareerProfile (headline, executive
  summary, core competencies, photo), Experience ("Professional
  Experience," with a Present-role checkbox), Education, Certifications,
  Career Goals, Career Highlights, Key Achievements, Peer Endorsements
  (self-managed testimonials) — all with full CRUD, ownership checks,
  soft delete, and manual reordering. Done and iterated through several
  rounds of real user bug reports.
- **UI enhancement round** (post-Phase 2, pre-Phase 3) — done. Global
  app shell: four always-fixed regions (Left Nav, Header, Footer, Right
  Nav) around one scrollable center panel, sized off shared `--shell-*`
  CSS variables so the fixed regions and the center panel's insets can
  never drift out of sync. Footer AI Chat: UI shell, message list,
  auto-scroll, and real DB persistence (`app/domain/chat/`) — the
  assistant reply is a placeholder echo
  (`ChatService._placeholder_reply`) until the AI Platform is wired to a
  live provider (Phase 4/8 territory). Header: per-route page
  name/purpose (`frontend/src/lib/nav-items.ts`) plus a quote of the day
  from an external API behind a small backend adapter
  (`app/adapters/quotes/`), swappable later without touching the
  frontend. Right Nav: user identity/date/time/Settings, plus a
  Career-Profile-specific target-roles widget — its own entity with a
  stable id (`TargetRole` in `app/domain/career_profile/`), not a plain
  string list, specifically so future tagging of profile items against
  a role won't need a rewrite. Career Profile page: every section
  collapsible, alternating card backgrounds computed from each section's
  *current* render position (not hardcoded — sections are now
  user-reorderable, with the order persisted via
  `CareerProfile.section_order`), bold/italic/colored dates everywhere,
  Core Competencies and Executive Summary split out into their own
  cards, the photo/headline strip now a page-level sticky element with
  Executive Summary onward scrolling normally beneath it, and
  confirm-before-delete (`ConfirmDialog`) on every delete action.
- **Phase 3** — Skill Intelligence, since simplified to plain free text
  (see ADR-005). Originally shipped as a full catalog-backed domain
  (global `Skill`/`SkillCategory`, `RoleTag`/`SkillRoleTag` many-to-many
  role matching, `UserSkill` with proficiency levels, `TargetRoleSkill`
  catalog links, a blended target-role + catalog-category gap analysis)
  across four iterative rounds — then, on explicit user review, that
  entire catalog/proficiency/category model was removed as more than the
  feature needed. Current shape: **My Skills** is not a separate entity
  at all — it's the exact same field as Career Profile's Core
  Competencies (`CareerProfile.core_competencies`, a plain
  `list[str]`), just a second card/view on the `/skills` page with its
  own immediate-commit add/remove UX (Core Competencies keeps its
  original Edit/Save batch UX; both read/write the same field, so
  they're trivially always in sync). **Target Role Skill Requirements**
  is `TargetRole.required_skills: list[str]` — a plain JSON column
  living directly on `TargetRole` (`app/domain/career_profile/entities.py`),
  with add/remove methods on `TargetRoleService`
  (`add_required_skill`/`remove_required_skill`, case-insensitive
  dedup) reusing the existing `get_owned_or_raise` ownership check —
  no separate link table, no rename (nothing shared left to rename).
  **Gap Analysis** (`app/application/skill_intelligence/gap_analysis_service.py`,
  the only file left in the `skill_intelligence` app layer) is pure
  computation with no storage of its own: for each of the user's target
  roles, `required_skills` minus `core_competencies`, matched
  case-insensitively — the catalog-driven "core gaps" half was dropped
  entirely along with categories. Page layout at `/skills`
  (`frontend/src/features/skill-intelligence/`) is unchanged: three
  fixed sections (My Skills, Target Role Skill Requirements, Gap
  Analysis). The "+Add" affordance on Target Role Skill Requirements
  moved to a top-right button (was a bottom-left text link). Every
  delete action in this domain (and going forward, every domain)
  confirms first via `ConfirmDialog` — a standing default, not decided
  per-feature.
- **UI redesign round 2 + Settings + Profile enrichment** (post-Phase 3)
  — done. Nav/visual overhaul: the single plum accent color was replaced
  by the rainbow gradient design language described under "Frontend
  conventions" above, applied to buttons, active nav states, borders,
  and icons throughout; Left Nav is now always the same 4 items on
  every route, with Right Nav owning per-page context (target-roles
  widget, Settings sub-nav) plus Settings/Sign-out pinned to its bottom
  box. A real **Settings > Profile** self-service page
  (`frontend/src/features/settings/SettingsProfilePage.tsx`,
  `PATCH /api/v1/identity/me`,
  `app/application/identity/update_user_profile.py`) replaced what had
  been placeholder/hardcoded name data — this is also why `User` gained
  proper separate `first_name`/`last_name` fields (previously only a
  blended `full_name`/`display_name` existed) and a real `last_login_at`
  column (captures the *previous* login, read before the new login
  overwrites it, so "Last logged in" never drifts to "now"). The Right
  Nav identity box shows a time-of-day greeting plus the user's name in
  formal salutation order — "Salutation Lastname, Firstname" (e.g.
  "Mr. Smith, John") — deliberately not the blended `full_name`, which
  reads "Salutation Firstname Lastname". The Settings > Profile form was
  then extended with `phone_number`, `country`, `language`, and a
  structured (not single-field) `address` — see "Frontend conventions"
  for the country-aware formatting/layout details. Every field added
  here also had to be threaded through the JWT claims propagation
  points described under "Auth: sliding session" above, since the Right
  Nav reads identity from the in-memory auth store (populated at login/
  profile-save), not a live `/me` call on every render.
- **Phase 4** — AI Platform real wiring — done. Real Anthropic adapter
  (`app/adapters/ai_providers/anthropic_provider.py`, `anthropic` Python
  SDK) implements `LLMProviderInterface`. `LLMService`
  (`app/ai_platform/llm_service/service.py`) is the concrete
  orchestrator — resolves the active approved prompt and active model
  from two new Postgres tables (`prompt_versions`, `model_versions` —
  reference data, no RLS, same shape as `permissions`/`roles`), renders
  the template, calls the provider, and logs every invocation to a
  third new table (`ai_invocations` — tenant-owned, RLS-enforced like
  every other domain table) for the governance audit trail ADR-004
  requires. `scripts/seed_platform_defaults.py` now also seeds the
  `career_coach_chat` approved `PromptVersion` and an active
  `ModelVersion` row (defaults to `claude-sonnet-5`, overridable via
  `AI_DEFAULT_MODEL` — but per ADR-004, switching models afterward is a
  DB update to that row, not a redeploy). The footer AI Chat
  (`app/application/chat/chat_service.py`) is the first real caller: it
  renders recent conversation history plus the latest message into the
  prompt template and calls `LLMService.generate()` — a provider
  failure (no API key configured, rate limit, network error) degrades
  to an apologetic in-chat message rather than a 500, since the
  conversation itself is persisted either way. One interface change
  from the Phase 0 scaffold: `LLMRequest` gained a `model_name` field —
  the Phase 0 shape only carried opaque registry IDs
  (`prompt_version_id`/`model_version_id`), and the provider adapter
  needs the literal model string (e.g. `"claude-sonnet-5"`) to actually
  call the API; `LLMService` resolves it from the active `ModelVersion`
  before building the request. **User-facing model selection** (added
  same day, post-wiring): Settings > AI Model
  (`frontend/src/features/settings/SettingsAIModelPage.tsx`) lets each
  user pick which catalog model powers their own chats, from
  `GET /api/v1/ai-platform/models` / `PATCH /api/v1/ai-platform/model-preference`
  (`app/application/ai_platform/model_preference_service.py`). This
  drove two more schema/design changes: `ModelVersion.is_default`
  (exactly one "active" row is the platform default among possibly
  several selectable ones — `model_versions` is now seeded with 3:
  Opus 5 / Sonnet 5 (default) / Haiku 4.5) and `User.preferred_model_version_id`
  (nullable FK, `null` = "use the platform default"). `LLMService`'s
  constructor changed from a single `provider` to
  `providers: Mapping[str, LLMProviderInterface]` keyed by
  `ModelVersion.provider` — resolving a model whose provider has no
  registered adapter raises `ProviderNotConfiguredError` rather than
  silently using the wrong provider. **Second provider wired same day:
  Ollama** (`app/adapters/ai_providers/ollama_provider.py`), for local,
  free inference against models already installed on the user's
  machine — `qwen2.5:7b` and `qwen2.5:3b` are seeded into
  `model_versions` (`cost_per_1k_tokens=0`, genuinely free, unlike the
  Anthropic rows' illustrative figures). No official Ollama SDK exists,
  so the adapter is a plain `httpx` POST to `/api/chat` (same pattern as
  `app/adapters/quotes/zen_quotes_provider.py`), mapping Ollama's
  `prompt_eval_count`/`eval_count`/`num_predict` to the
  input/output-tokens/max-tokens shape every other provider uses. The
  shared `AIProviderError` moved out of `anthropic_provider.py` into
  its own `app/adapters/ai_providers/errors.py` so the two adapters
  don't depend on each other. **Docker networking gotcha**: Ollama runs
  on the host, not in `docker-compose.yml`, so the backend container
  reaches it via `OLLAMA_BASE_URL=http://host.docker.internal:11434`
  (Docker Desktop's host-loopback DNS name) — plain `localhost` from
  inside the container would resolve to the container itself, the same
  class of bug as `DATABASE_URL`/`OBJECT_STORAGE_ENDPOINT` above.
  Verified live: real chat replies from both `qwen2.5:3b` and
  `qwen2.5:7b` through the full pipeline (model-preference switch,
  multi-turn conversation history reaching the local model, and a real
  `ai_invocations` row with actual token counts/latency) — not just
  unit-tested with fakes.
- **AI Career Coach page** (post-Phase 4, `/coach`) — done. A dedicated
  full-page view onto the exact same conversation the footer's
  persistent chat bar sends into (same `chat-store`/conversation_id,
  same `POST /api/v1/chat/messages`) — not a second conversation or
  endpoint. The send logic was pulled out of `AppFooter.tsx` into
  `frontend/src/hooks/useChatComposer.ts` so both the footer input and
  the Coach page's suggested-prompt chips
  (`frontend/src/features/coach/suggested-prompts.ts`) drive the same
  flow. Suggested prompts are built from the person's real profile data
  (target roles, gap-analysis missing skills) with the actual role/skill
  names woven directly into the prompt text — the chat backend only ever
  receives conversation history plus the literal message, so this is
  the only grounding mechanism, not a backend prompt change.
  `AppShell.tsx` suppresses the generic compact `ChatThread` specifically
  on `/coach` (CoachPage renders its own richer, labeled thread) to avoid
  rendering the same messages twice.
- **Phone login (Firebase Phone Auth)** — done, verified live end-to-end
  with a real Firebase project (`career-compass-ai-c749f`) and a real
  phone/test number, repeated successfully multiple times in a row.
  Deliberately **not** a second `IdentityProviderInterface`
  implementation — Firebase only proves phone ownership (it has no
  notion of tenants/users); matching that verified number to a Career
  Compass user and minting our own JWT still goes through
  `InternalJWTProvider.authenticate_with_phone`
  (`app/adapters/identity_providers/internal_jwt.py`), the phone-login
  counterpart to `authenticate_with_credentials`. The frontend talks to
  Firebase directly (`signInWithPhoneNumber`/`confirmationResult.confirm`,
  see `frontend/src/lib/firebase.ts` +
  `frontend/src/features/auth/PhoneLoginForm.tsx`) and only ever hands
  the backend the resulting ID token
  (`POST /api/v1/identity/login/phone`) — the OTP code itself never
  reaches this backend, and neither does an SMS provider credential of
  our own to manage; Firebase owns sending the code, reCAPTCHA-backed
  abuse protection, and code expiry/retry limits entirely. New
  `User.phone_number_e164` column (unique per tenant, nullable) is
  computed server-side via `phonenumbers` whenever
  `phone_number`+`country` are saved together
  (`UpdateUserProfileService`) — this is the only field phone login
  looks up against, separate from the free-text `phone_number` display
  field, since Firebase's verified claim is always E.164 and the
  free-text field is deliberately unvalidated (see its own comment).
  Both `get_authenticate_user_service` and `AuthenticateUserService`
  treat a missing/misconfigured Firebase adapter as "phone login not
  configured" (`PHONE_LOGIN_NOT_CONFIGURED`) rather than raising — email/
  password login is completely unaffected either way regardless of
  Firebase's setup state, verified live.

  Real setup on console.firebase.google.com, not just code: Web app
  config (apiKey/appId → `frontend/.env.local`'s `VITE_FIREBASE_*`) and
  a service-account key (Project Settings → Service Accounts → Generate
  new private key → `backend/secrets/firebase-service-account.json`,
  gitignored, bind-mounted read-only into the backend container —
  `FIREBASE_SERVICE_ACCOUNT_FILE` in `.env`). Firebase's own **Phone
  numbers for testing** feature (Authentication → Sign-in method →
  Phone → "Phone numbers for testing") is genuinely useful for local dev
  going forward — a fixed number+code pair (e.g. `+16505553434` /
  `123456`) skips real SMS and billing, so it's usable in a browser
  without most of the gotchas below. `phase4@test.com` already has
  `+1 650-555-3434` saved as its phone number for exactly this.
  **Correction, 2026-08-11: it does not skip reCAPTCHA** — confirmed
  live that a fresh test number still hit a genuine visible reCAPTCHA
  challenge when driven by an automated Playwright session (see the
  "Phone login for Personal accounts" status entry further down).
  reCAPTCHA verification is a client-side precondition that runs before
  Firebase's backend ever checks whether the number is a registered
  test number — the test-number feature only short-circuits the real
  SMS send/billing *after* a valid reCAPTCHA response already exists.
  An origin with a degraded reCAPTCHA risk score (heavy same-day
  automated testing, in particular) gets challenged regardless of which
  number is used; a real human on an ordinary browsing pattern
  generally isn't affected.

  **Five real gotchas hit getting this working live, all fixed** (none
  of these show up in code review — only actually running the flow
  surfaced them):
  1. Firebase's `getAuth()` throws synchronously (`auth/invalid-api-key`)
     for an empty/invalid config, and since ES module top-level code
     always runs on import regardless of which LoginPage tab is active,
     doing this eagerly in `lib/firebase.ts` crashed the *entire* app —
     including the unrelated email/password path — the moment
     `PhoneLoginForm` was merely imported, before Firebase credentials
     were ever configured. Fixed by making `getFirebaseAuth()` a lazy,
     memoized function called only from inside `PhoneLoginForm`'s submit
     handlers, with a `FirebaseNotConfiguredError` surfaced as a plain
     inline message instead of a blank white screen.
  2. **SMS region policy** (Authentication → Settings → SMS region
     policy) blocks phone verification by country until explicitly
     allowed — surfaced as `auth/operation-not-allowed`, unrelated to
     billing or code.
  3. Phone Auth requires the **Blaze** billing plan, not the free Spark
     plan — `auth/billing-not-enabled` even with zero actual usage. A
     freshly-added billing account can also sit in a manual-review hold
     specifically for SMS-capable APIs.
  4. **Never recreate the `RecaptchaVerifier` on a failed retry** —
     `PhoneLoginForm.tsx` originally called `.clear()` and rebuilt it
     after every error, which threw "reCAPTCHA has already been
     rendered in this element" on the next attempt: the underlying
     `grecaptcha` widget is tied to its container DOM node and can't be
     re-rendered into that same node, even after `.clear()`. Fixed by
     creating the verifier once (lazily, on first use) and reusing it
     for the component's whole lifetime — invisible verifiers are
     designed to be reused across multiple `signInWithPhoneNumber` calls
     anyway, so there was never a need to recreate one per attempt.
  5. **Docker Desktop/WSL2 clock drift** (~1 second, worse right after
     the host wakes from sleep) intermittently failed real token
     verification with `InvalidIdTokenError: Token used too early` —
     `verify_id_token`'s default zero clock-skew tolerance rejected a
     token Firebase had only just issued. Fixed with
     `clock_skew_seconds=10`. Also dropped `check_revoked=True` from the
     same call — it added an extra round-trip that failed intermittently
     for a just-issued token (likely Firebase-side propagation lag on
     `tokensValidAfterTime`), and this app never calls Firebase's
     `revoke_refresh_tokens()` itself, so there's no legitimate
     "revoked elsewhere" case to guard against here anyway. Both changes
     are in `app/adapters/identity_providers/firebase_phone.py`.
- **Phase 4.5.1 — CIKG Core Graph Foundation** (2026-07-29, `app/domain/career_intelligence/`)
  — done, verified live. The narrowest slice of the 17-doc CIKG
  architecture (see project memory's `cikg_architecture` entry for the
  full approval history): `Skill`, `SkillCategory`, `Competency`,
  `CikgRole` (a job-role node — named `CikgRole`/`cikg_roles`, not
  `Role`/`roles`, since that name is already the RBAC role table) +
  the `member_of` (`skill_competency_memberships`), `requires`
  (`role_required_skills`), and `related_to` (`related_skills`) edges,
  the category hierarchy (`category_parents`,
  `skill_category_memberships`), and `skill_aliases` (ADR-006 §3's
  free-text-to-canonical soft link). All global reference data — no
  `tenant_id`, no RLS, same shape as `prompt_versions`/`model_versions`.
  Governance is deliberately minimal per the roadmap: `content_status`
  CHECK-constrained to `('draft', 'approved')` only, single-approver
  (no `in_review`), enforced by five new `cikg.content.*` permissions
  (`create`/`review`/`approve`/`deprecate`/`admin`) and a new
  `cikg_curator` role granted create+review+approve —
  `ContentGovernanceService` is the one-class-per-verb create-draft/
  approve workflow every node and edge type shares.
  **Scope decision made at the start of this build**: the roadmap
  (`cikg-mvp-roadmap.md`) defers `prerequisite_of`/`specializes`/
  `synonym_of` to MVP 2B (they need the cycle-detection-at-approval
  workflow that ships then), but the seed-data spec
  (`cikg-mvp1-seed-data.md`) actually uses `prerequisite_of`/
  `specializes` throughout its worked examples — a real inconsistency
  between two "approved" docs. Resolved, per explicit user direction,
  by following the roadmap strictly: every `prerequisite_of`/
  `specializes` edge in the source spec was dropped from the seed
  script (`scripts/seed_cikg_mvp1.py`), seeding only `related_to`.
  Healthcare's seed content has zero `related_to` edges of its own
  (all its ontology edges in the spec are `prerequisite_of`/
  `specializes`), so it only meets MVP 1's "at least one ontology edge
  per domain" exit criterion via the spec's own cross-domain edge (Risk
  Analysis <-> Clinical Risk Assessment) — verified live, not assumed.
  **`SkillCategory.name` is deliberately not globally unique** (caught
  during seeding, not design review) — the seed spec itself reuses
  "Regulatory" as a category name under both Healthcare's Health
  Information & Compliance and Finance's Risk & Compliance; disambiguation
  is by hierarchy position (`category_parents`), not name, so
  `SkillCategoryRepository` has no `get_by_name`.
  **A real async/ORM bug caught by testing the API live, not by
  review**: every `approve()` repository method originally did
  `session.flush()` then mapped the model straight to a domain
  dataclass — `updated_at`'s `onupdate=func.now()` marks that column
  expired after an UPDATE, and accessing it outside an awaited ORM call
  raised `MissingGreenlet`. `create()` methods never hit this (Postgres
  RETURNING populates server-generated columns in the same round trip
  on INSERT), only `approve()`'s UPDATE path did. Fixed by adding
  `await session.refresh(model)` after `flush()`, matching the same
  pattern career_profile.py's `update()` methods already established —
  caught by actually calling the API end-to-end with a real JWT and a
  temporarily-granted `cikg_curator` role (reverted immediately after),
  not by reasoning about the code.
  Seed content: 97 skills / 49 categories / 13 roles / 17 `related_to`
  edges / 7 `skill_alias` examples across the 5 seed domains
  (`scripts/seed_cikg_mvp1.py`, idempotent — verified via a clean
  re-run producing zero new rows). MVP 1's exit criterion (a `Skill` in
  every domain with a populated hierarchy path, at least one ontology
  edge, and at least one `skill_alias` resolving a real test user's
  existing free-text `core_competencies` entry) was verified against
  the real Postgres database and through `SkillAliasResolutionService`
  called directly against real data — `name-qa@example.com`'s existing
  `"Python"` competency resolves to canonical `Skill` "Python
  Programming". A minimal read/write REST API exists at
  `/api/v1/career-intelligence/*` (23 endpoints) — reads need only an
  authenticated identity, writes are gated by `cikg.content.create`/
  `cikg.content.approve`, verified live including a correct 403 for a
  user without those permissions.
- **CIKG MVP 2A — Search Foundation** (2026-07-29) — done, verified
  live. Hybrid search over the MVP 1 graph per
  `cikg-semantic-search.md`: `content_embeddings` (pgvector
  `vector(768)` + HNSW index, polymorphic across
  `Skill`/`CikgRole`/`Competency` — the only CIKG node types with real
  free text; `SkillCategory` is excluded, already browsable via
  `GET /categories`) and `embedding_models` (mirrors `model_versions`'
  reference-data shape), plus a generated `search_vector` `tsvector` +
  GIN index directly on `skills`/`cikg_roles`/`competencies` — the
  first tsvector/GIN usage in this codebase. Embedding provider is
  Ollama-only (`app/adapters/ai_providers/ollama_embedding_provider.py`,
  mirroring `ollama_provider.py`'s exact shape;
  `app/ai_platform/embeddings/` was an empty Phase-0-reserved slot,
  now filled) — `nomic-embed-text` (768-dim), no paid provider wired,
  per the roadmap's explicit MVP 2A scope. `SearchService`
  (`app/application/career_intelligence/search_service.py`) implements
  cikg-semantic-search.md's exact worked-example algorithm: resolve the
  query to a canonical `Skill` (reuses `SkillAliasResolutionService`),
  traverse its approved `related_to` edges (graph — ranks highest,
  score 2.0 flat, always above the ~0-1 range of fulltext/vector
  scores), then full-text (`ts_rank`) and vector (pgvector cosine KNN)
  as supplementary signals, `category_id`/`role_id` as a hard
  post-filter (skills only), all weighted by a live-computed
  `knowledge_quality_score` (deliberately simple per MVP 2A scope —
  `relationship_count` only; source-authorship/usage/freshness/conflict
  factors are explicitly deferred, per cikg-semantic-search.md, to when
  their inputs actually exist). **`knowledge_quality_score` is computed
  live per query, not via a background job** — a deliberate MVP 2A
  scope decision (confirmed with the user before building): this
  codebase has no job scheduler, and at ~110 embeddable nodes a live
  computation is cheap; revisit only if content volume or query latency
  later demands a real batch job. `EmbeddingIndexingService`
  (`scripts/embed_cikg_content.py`) is idempotent — re-embeds only
  content whose text changed since its last embed (sha256 hash
  comparison), verified live via a clean re-run producing zero new
  embeddings. **Vector similarity's actual value verified live**, not
  assumed: `q=handling customer objections` (zero keyword overlap with
  any skill) correctly top-ranks "Objection Handling" purely via
  `matched_via: ["vector"]`; `q=Data Analysis` top-ranks its
  `related_to` neighbors ("Python Programming",
  "SQL & Relational Database Querying") via `matched_via: ["graph"]`,
  above the plain full-text self-match, over real Ollama-generated
  embeddings (not mocked). One real bug caught building this, not by
  review: `SkillAliasResolutionService.resolve()` only ever checked the
  `skill_alias` table, never a skill's own canonical name — so a query
  exactly matching a real `Skill.name` (not registered as its own
  alias) silently failed to resolve and skipped the graph-traversal
  step entirely. Fixed (exact-name match now tried first), regression
  test added. New endpoint: `GET /api/v1/career-intelligence/search`
  (any authenticated user, read-only) — 24 career-intelligence
  endpoints total now.
- **CIKG MVP 2B — Governance Expansion** (2026-07-29) — done, verified
  live. **The write path was fully rewritten, not extended**: per the
  user's explicit choice (`cikg-api-boundaries.md`'s "no CIKG resource
  is ever writable directly — every change is `POST /revisions`"),
  MVP 1's `ContentGovernanceService` and its ~19 direct
  `create_draft_*`/`.../approve` endpoints are gone entirely, replaced
  by `ContentRevisionService` (`app/application/career_intelligence/content_revision_service.py`)
  and 7 generic endpoints under `/api/v1/career-intelligence/revisions`
  (propose/submit/approve/reject/mark-rejected/list/batch-approve) — 16
  career-intelligence endpoints total now (read endpoints unchanged).
  New tables: `content_revisions` (the `draft`→`in_review`→`approved`/
  `rejected` staging area — nothing touches a live row until an
  `in_review` revision is approved) and `content_history` (append-only
  prior-state snapshots, written automatically when an approved
  revision edits an already-live entity). **Consequence**:
  `content_status` on every governed node/edge table was narrowed from
  `('draft', 'approved')` to `('approved', 'deprecated')` — `draft`/
  `in_review` now live exclusively on `content_revisions.status`,
  verified via a defensive zero-draft-rows check built into the
  migration itself before narrowing the constraint. Three new
  Skill↔Skill edge types unlocked by the DAG cycle-detection this slice
  delivers: `prerequisite_of`/`specializes` (directed,
  cycle-checked at approval via
  `app/domain/career_intelligence/graph_validation.py`'s plain BFS —
  the first graph-traversal logic in this codebase, no recursive SQL
  CTE) and `synonym_of` (symmetric, same canonical-ordering/self-loop
  rule as `related_to`, no cycle check). The 13
  `prerequisite_of`/3 `specializes` edges MVP 1 deliberately dropped
  (see that phase's status entry) were re-added via
  `scripts/reseed_cikg_prerequisite_specializes.py`, transcribed
  directly from `cikg-mvp1-seed-data.md`. **The literal MVP 2B exit
  criterion verified live**: proposing the reverse of an
  already-approved `prerequisite_of` edge (an AI-suggested edge,
  `confidence=0.8`) is correctly blocked at `approve()` with
  `EDGE_APPROVAL_WOULD_CREATE_CYCLE`, and the revision stays `in_review`
  untouched rather than being silently dropped — real HTTP round trip,
  not a unit test with fakes. Batch approval
  (`import_batch_id`) and edit-with-history (proposing a new
  description for an already-approved `Skill`, confirming
  `content_history` captured the *prior* description) were also
  verified live. **A real bug caught by that live batch-approve test,
  not by review**: `search_vector` (MVP 2A's generated tsvector column)
  had no `Computed()` marker on the ORM model, so any fresh INSERT
  through the ORM (any brand-new node approved via a revision) failed
  with `psycopg.errors.GeneratedAlways` — MVP 2A's own seed data never
  hit this because it predated the column's existence, so no new
  ORM-level INSERT had exercised this path until MVP 2B's
  revision-approval flow did. Fixed by adding `Computed(...)` (matching
  the migration's actual generation expression) to all three affected
  models. **Known, documented limitation**: `batch_approve` isolates
  `ValidationError`-style failures (the cycle check, which runs in
  Python before any DB write) so one blocked edge doesn't block the
  rest of a batch, but a genuine DB-level constraint violation would
  abort the whole batch's shared transaction — accepted as out of scope
  for this slice since the literal exit criterion never exercises that
  path (see `content_revision_service.py`'s docstring). Full
  `in_review`/multi-reviewer workflow beyond single-approver,
  automatic conflict *detection* (vs. the `reject`/`mark_rejected`
  primitives this slice exposes for a human to resolve one), and a real
  AI-suggestion *generation* pipeline remain explicitly deferred past
  MVP 2B, per the roadmap's own "Also Deferred Past MVP" list.
- **Phase 5 — Resume Intelligence** (2026-08-04) — done, verified live.
  New `app/domain/resume_intelligence/` domain: upload a PDF/DOCX resume
  → parse it → use an LLM to extract structured data → the user reviews
  and accepts/rejects individual items before anything is written into
  the *existing* Career Profile (Experience/Education/Certifications/
  headline/summary/core_competencies) — deliberately no parallel resume
  data model of its own. Parsing is synchronous within the upload
  request (no job queue in this codebase, same call already made for
  CIKG's `knowledge_quality_score`): `pdfplumber`/`python-docx` extract
  raw text (`app/adapters/parsing/resume_text_extractor.py`, run via
  `asyncio.to_thread` — CPU-bound sync libraries, same pattern as boto3
  calls elsewhere), then `LLMService.generate(use_case="resume_extraction")`
  (reusing Phase 4's AI Platform as-is — a new seeded `PromptVersion`,
  no other AI Platform changes) returns JSON that's normalized (missing
  fields defaulted, individual malformed list items dropped rather than
  failing the whole resume) and stored on a new `resumes` table
  (tenant-owned, RLS enabled+forced, single `ResumeRepository` — a
  resume row is write-once, no `update()`/`move()`). A failure at any
  step (text extraction, the LLM call, malformed JSON back) is caught
  and persisted as `status="failed"` with an `error_message` rather than
  raising — verified live both ways: a missing `ANTHROPIC_API_KEY`
  correctly degrades to a `failed` row, and switching the test user's
  model preference to a local Ollama model (`qwen2.5:7b`, already seeded
  from Phase 4) correctly produces a real `parsed` extraction end to end.
  **Real security decision made mid-build, not assumed**: the existing
  `S3ObjectStorageRepository`/`ObjectStorageRepository` (profile photos)
  makes its bucket bucket-wide public-read by design — wrong for
  resumes, which carry real PII. Extended the same adapter class with a
  second, private bucket (`OBJECT_STORAGE_RESUMES_BUCKET`) and three new
  methods (`upload_private`/`get_presigned_url`/`delete_private`,
  ported behind a new `PrivateObjectStorageRepository` Protocol in
  `app/domain/resume_intelligence/storage.py`) rather than reusing the
  public path as-is — verified live: an anonymous `curl` against a
  resume's object URL gets `403`, against the same-shaped photo URL
  gets `404` (reachable, just not found) — confirming the resumes
  bucket is genuinely private and the photos bucket genuinely isn't.
  `ResumeMergeService` (`app/application/resume_intelligence/`) takes
  the user's per-item accept/reject decisions and calls the *existing*
  `ExperienceService.add()`/`EducationService.add()`/
  `CertificationService.add()`/`CareerProfileService.update()` exactly
  as every other caller does — no duplicated profile-mutation logic.
  Skill merging dedups case-insensitively against current
  `core_competencies`, same rule `TargetRole.add_required_skill` already
  established. Verified live end-to-end via real HTTP calls with real
  JWTs across two tenants (not just unit tests): upload → real-Ollama
  extraction → `GET /latest` correctly 404s for a different tenant
  (cross-tenant isolation through the real RLS-backed path, not a raw
  superuser SQL check, which would have bypassed RLS meaninglessly) →
  `POST /merge` with a subset of indices/skills → confirmed via
  `GET /career-profile/*` that only the accepted items were written.
  18 new unit tests (fake in-memory repositories, real
  `ExperienceService`/`EducationService`/`CertificationService`/
  `CareerProfileService` wired against them — the same DI shape
  `app/api/dependencies.py` uses against real repositories) cover both
  services including the failure/degradation paths. Frontend: new
  `/profile/resume` page (`frontend/src/features/resume-intelligence/`,
  unlisted route — Left Nav stays the fixed 4 items — reached via an
  "Import from Resume" button on the Career Profile page), upload UI
  mirroring `ProfileHeader.tsx`'s hidden-file-input pattern, and a
  genuinely new review-screen UI (no accept/reject-list precedent
  existed anywhere in this app before — Gap Analysis is read-only, My
  Skills is single-select-and-add) built from existing primitives
  (`Card`, `Badge`, `ConfirmDialog`). Selection state for the review
  checkboxes is initialized fresh per resume via a `key={resume.id}`
  remount rather than a `useEffect` re-sync — deliberately sidesteps the
  reactive-re-sync bug class CLAUDE.md already documents elsewhere,
  since a `key` change unmounts/remounts instead of clobbering
  in-progress (de)selections on an unrelated background refetch. After
  a successful merge the resume is also discarded (`DELETE`) so
  revisiting `/profile/resume` doesn't re-offer already-merged items for
  a second, duplicating merge. Verified live in a real headless browser
  (Playwright, driven directly — no `chromium-cli` available on this
  Windows host): logged in, navigated via the app's own client-side
  router (a hard `page.goto` to an internal route loses the session,
  since the access token is deliberately kept in-memory only — see
  `auth-store.ts` — not a bug, just a test-script gotcha worth noting),
  uploaded a real PDF, watched the review screen populate from a real
  Ollama extraction, deselected one experience entry, merged, and
  confirmed on the real (expanded) Career Profile page that the
  accepted entry appears and the deselected one does not.
- **Phase 5 redesign — Resume Intelligence becomes a history, not a
  slot** (2026-08-04, same day, prompted directly by the user after
  live-testing Phase 5 with their own real resume) — done, verified
  live. Two of the day's own design choices above were reversed by
  explicit user direction once the single-resume shape proved wrong in
  practice: **(1) Resume Intelligence is now a 5th permanent Left Nav
  item** (`/resumes`, `nav-items.ts`) — a deliberate, explicit
  departure from the "Left Nav is always the same 4 items" convention
  documented under "Frontend conventions" above, which still holds for
  every *other* nav decision, this is a one-off carve-out, not a
  reversal of the rule. The old unlisted `/profile/resume` route and
  its "Import from Resume" button on the Career Profile page are gone.
  **(2) Resumes are now real history, not a superseded single row**: a
  person keeps multiple resume versions, optionally each tagged to a
  different `TargetRole` (new nullable `Resume.target_role_id` FK,
  migration `b7e4c8a91f3d`). `ResumeRepository` changed from
  `get_latest_for_user`/`soft_delete_all_for_user` to
  `list_for_user`/`get_by_id` — an upload no longer discards any prior
  resume, and a merge no longer auto-discards the just-merged resume
  either (both were deliberate Phase-5-day behaviors that only made
  sense under the single-slot model). **Delete removes only the resume
  record** — already-merged Career Profile data is never touched or
  rolled back by deleting the resume that produced it, confirmed
  explicitly with the user rather than assumed. New `GET
  /resume-intelligence` (list, lightweight `ResumeSummary` shape) and
  `GET /resume-intelligence/{id}` (single, full detail) replace the old
  `GET /resume-intelligence/latest`. `ResumeIntelligencePage.tsx`
  replaced `ResumeImportPage.tsx`: a history list (target-role tag per
  row where linked) plus an upload card with a target-role `<Select>`,
  and the same review/merge UI as before now reached per-resume rather
  than for a single implicit latest one.
  This redesign session was also the second live-debugging pass on the
  Phase 5 extraction pipeline itself, using the user's own real
  resume — a real DOCX bug (`document.paragraphs` never sees table
  content at all; `_extract_docx` rewritten to walk
  `document.element.body.iterchildren()` in document order via
  `_iter_block_items()`, matching `w:p`/`w:tbl` tags) turned out to be
  the likely root cause of several earlier "section went missing"
  reports, since every prior real-resume test happened to be a Word
  file. A second, distinct root cause for missing/incomplete sections
  under token pressure: the LLM was writing full-paragraph
  `description` fields and running out of its response token budget
  before reaching every section — reordering the JSON schema key order
  only shifted *which* section got sacrificed, not a real fix; the
  actual fix was an explicit prompt instruction to keep every
  description to one concise sentence, verified live to produce
  complete extractions across all categories. Also fixed live this
  session: an experience item with an unparseable/missing start date
  no longer aborts the *entire* merge (skips just that item, reports it
  in `skipped_experience_titles`); Education vs. Certification
  miscategorization (employers and professional-membership bodies were
  landing in Education) fixed via explicit prompt field guidance;
  "Present"/"Current" roles were incorrectly nulling `start_date` along
  with `end_date`; Executive Summary was being nulled whenever its
  wording overlapped the headline, since no prompt guidance
  distinguished the two fields at all. The prompt template
  (`RESUME_EXTRACTION_PROMPT_TEMPLATE` in `seed_platform_defaults.py`)
  went through 9 live-seeded versions across the full Phase 5 + redesign
  session addressing these findings one at a time, each verified
  against the user's actual resume, not synthetic test data.
- **Career Profile bulk clear + resume upload cancel** (2026-08-04,
  post-Phase-5-redesign) — done, verified live. Two independent
  additions requested together: (1) a page-level "Clear Career Profile"
  button on `CareerProfilePage.tsx` that wipes the *entire* profile —
  photo, headline, summary, core competencies, and every entry across
  all 7 list-domains (Experience/Education/Certifications/Career
  Highlights/Key Achievements/Career Goals/Peer Endorsements) — plus a
  "Clear" button on each of the 8 `SECTION_DEFS` section cards that
  clears only that section, both gated behind `ConfirmDialog` per the
  standing confirm-before-delete convention; (2) a Cancel button on the
  Resume Intelligence upload flow. **Backend**: every domain repository
  gained a bulk `soft_delete_all_for_profile`/`soft_delete_all_for_user`
  (single `UPDATE ... WHERE ... deleted_at IS NULL` statement, not a
  per-item loop) and its application service gained a matching
  `clear_all()`; `CareerProfileService` gained `delete_photo()` (best-
  effort — the storage key is reconstructed from `photo_url`'s file
  extension since the key itself was never persisted separately, and a
  storage-side failure is caught and swallowed rather than blocking the
  DB-side clear, since the DB field is the source of truth for "does
  this profile have a photo," not the object's actual presence in the
  bucket). A new orchestrating `ClearCareerProfileService`
  (`app/application/career_profile/clear_profile_service.py`) fans out
  to all 7 domain services plus `CareerProfileService`, mirroring
  `ResumeMergeService`'s own reuse-existing-services pattern just in the
  write-nothing-but-delete direction. New endpoints all follow the
  existing per-item `DELETE .../{id}` shape but with **no id** —
  `DELETE /career-profile` (whole profile), `DELETE
  /career-profile/photo`, and `DELETE /career-profile/{experiences,
  educations, certifications, highlights, achievements, endorsements}`
  plus `DELETE /career-goals` (its own prefix, matching that domain's
  existing routing). Core Competencies has no dedicated clear endpoint —
  its frontend "Clear" button reuses the existing `PATCH /career-profile`
  with `core_competencies: []`, since that field already lives on
  `CareerProfileService.update()`. Verified live via direct HTTP calls
  (not just unit tests): whole-profile clear correctly reset every
  field/domain and left a different user's profile untouched; a real
  photo was uploaded then deleted, confirmed via an anonymous fetch
  against the object URL going from `200` to `404` — the S3 object is
  genuinely gone, not just unlinked from the profile row. New unit
  tests (`CareerProfileService.delete_photo`, including a simulated
  storage failure) and integration tests (`TestClearSection`,
  `TestClearWholeProfile` in `test_career_profile_flow.py`, real
  Postgres, cross-user isolation checked for both) — 243 backend tests
  passing. **Frontend**: `ConfirmDialog` gained optional
  `confirmLabel`/`confirmPendingLabel` props (default unchanged:
  "Delete"/"Deleting...") so the same component reads "Clear"/
  "Clearing..." for these actions without a second dialog component.
  **Resume upload cancel**: `apiClient.uploadFile` and `useUploadResume`
  both gained a threaded-through optional `AbortSignal`; `UploadCard`
  creates a fresh `AbortController` per upload attempt (stored in a
  ref) and shows a Cancel button only while `isPending`, clicking it
  aborts the in-flight `fetch`. **Real architectural limit, documented
  not hidden**: since resume extraction runs synchronously inside the
  backend request (no job queue exists in this codebase — same
  constraint noted throughout Phase 5), cancelling only abandons this
  browser tab's wait for the response; the server keeps running the
  extraction to completion and still writes a `resumes` row when it
  finishes, which simply appears in history like any other upload
  rather than opening automatically — there is no server-side
  cancellation path to hook into without adding a job queue, which is
  out of scope for this change. Verified live in a real headless
  browser (Playwright): added a competency, cleared just that section,
  confirmed it disappeared without touching an unrelated section;
  opened (and correctly canceled, to avoid destroying the live test
  tenant's data further) the whole-profile confirm dialog; and, using
  Playwright route interception to artificially delay the upload
  response (the dummy file otherwise failed extraction too fast to
  leave a real cancel window), confirmed the Cancel button appears
  during upload, clicking it shows "Upload canceled." instead of a
  scary error, and the upload control re-enables afterward — zero
  console errors throughout.
- **Same-day follow-up, from real user testing of the above** (2026-08-04)
  — done, verified live. Three issues reported after using the new
  clear/cancel features for real: (1) adding a new item to a collapsed
  section left it collapsed — the Add button lives in the section
  header and is reachable even while collapsed, but nothing then opened
  the section to show what was just added. Fixed in all 7 dialog-based
  sections (Core Competencies isn't affected — its add input only
  renders once already expanded) by expanding on a successful **add**
  specifically, not an edit, since `editingId` already distinguishes
  the two in every section's shared submit handler. (2) One real
  upload produced **three** `failed` entries in Resume History instead
  of one, and entries showed only a date, no time, making the
  duplicates impossible to tell apart. Root-caused live, not assumed:
  the just-shipped Cancel button aborts the *browser's* wait, but
  extraction keeps running server-side regardless (no job queue exists
  to actually stop it) — the UI going back to "ready" immediately after
  Cancel invited exactly this: cancel, retry, cancel, retry, with 2-3
  independent ~10-minute Ollama calls silently in flight at once, each
  eventually writing its own `failed` row. **First attempted a real
  fix**: `upload_resume` (`app/api/v1/resume_intelligence/router.py`)
  raced the extraction against `Request.is_disconnected()` polling (the
  documented Starlette pattern — task-cancel on client disconnect, so
  cancellation unwinds the coroutine before it ever reaches
  `resumes.create()`, no row written at all for a genuinely cancelled
  attempt). **Verified live that this does NOT work in this specific
  dev setup**: two separate real disconnect tests (a forced curl
  timeout, and a .NET `HttpClient` cancellation token) both still
  produced a `resumes` row once Ollama eventually replied minutes
  later — `Request.is_disconnected()` only reports a disconnect that
  the ASGI server already pushed onto the receive queue
  (`starlette/requests.py`'s implementation is a non-blocking peek, not
  an active probe), and that message reliably never arrived through
  Docker Desktop's Windows networking for these test clients. The
  router code is kept anyway (spec-correct, harmless, may well work
  behind a normal reverse proxy in a real deployment) but is **not**
  relied on to solve the dev-environment bug. The actual fix that
  matters here is honest UI messaging: `UploadCard`'s post-cancel state
  (`ResumeIntelligencePage.tsx`) no longer implies a clean stop —  a
  persistent (not auto-dismissing) note explains the previous attempt
  may still finish in the background and appear later, so a user
  cancelling and retrying does so with accurate expectations instead of
  the UI's own "ready to go" appearance being what caused the
  duplicate-attempt pattern in the first place. (3) Resume History now
  shows date **and time** (`formatDisplayDateTime`, new in
  `lib/date-format.ts`, local timezone) instead of date-only
  (`formatDisplayDate`) — directly requested, and specifically useful
  for telling near-simultaneous duplicate entries apart, which is
  exactly the scenario issue (2) produces when it does still happen.
  243 backend tests still passing; all three fixes verified live
  (Playwright for the auto-expand fix — confirmed a collapsed section
  reliably opens and shows the new item after Add; direct HTTP/curl and
  PowerShell `HttpClient` for the disconnect-race investigation itself).
- **Email verification + real "delete my account"** (2026-08-10) — done,
  verified live in dev; prod rebuild/redeploy not yet done. Signup is
  now two-phase for both Personal and Enterprise: nothing is written to
  `tenants`/`organizations`/`users` until an emailed link is clicked.
  New RLS-exempt `pending_signups` table (same reasoning as
  `password_reset_tokens` — must be resolvable before any tenant
  exists) holds a hashed password + opaque hashed token (reusing the
  password-reset feature's "raw token emailed, only its sha256 hash
  stored" pattern). `RequestPersonalSignupService`/
  `RequestOrganizationSignupService` (`app/application/identity/`)
  validate and email the link; `VerifySignupService` looks it up,
  creates the real account via a new `RegisterTenantService.execute_with_hashed_password()`
  (the existing `execute()` is now a thin wrapper around it, so the
  already-hashed pending-signup password isn't hashed twice), and
  auto-logs the person in via a newly-extracted
  `InternalJWTProvider.claims_for_user()` (previously duplicated inline
  in both the credentials and phone login paths). `/tenants` itself is
  deliberately untouched — it stays the low-level immediate-creation
  primitive ~30 existing integration tests already use for setup.
  Account deletion (`DELETE /api/v1/identity/me`) is immediate and
  real — no LinkedIn-style grace period, an explicit choice made
  because this codebase has no background job scheduler to support a
  delayed purge. Deletes the whole tenant (every tenant today has
  exactly one user, no invite feature yet) via explicit ORM-level
  deletes in dependency order in `SqlAlchemyAccountDeletionRepository`
  (`app/adapters/db/account_deletion.py`), not `ON DELETE CASCADE` —
  confirmed live via `information_schema` that no FK in this schema has
  cascade behavior, and adding it broadly was judged riskier than one
  explicit, order-verified deletion service for this codebase's
  maturity; a forgotten future tenant-owned table fails loudly (FK
  violation) rather than silently orphaning data. This also required
  narrowing the `audit_events_immutable` trigger from
  `BEFORE UPDATE OR DELETE` to `BEFORE UPDATE` only — every tenant has
  audit rows from its own creation, so deletion was flatly impossible
  under the original trigger; history still can't be *rewritten*, only
  a deleted tenant's own trail can now be removed along with the rest
  of its data. **One real bug found and fixed live, not by review**:
  `VerifyEmailPage.tsx` initially hung forever on "Verifying..." for a
  genuinely-failing verification (confirmed the backend correctly
  returned 401 in ~25ms) — see the new Frontend-conventions entry above
  ("Never call `.mutate()` synchronously inside a bare mount
  `useEffect`...") for the full root-cause and fix; StrictMode's
  dev-only double effect invocation was silently orphaning the
  mutation's subscription before its async response arrived. A second,
  minor issue from the same verification pass: `ResendEmailProvider`
  was relaying Resend's raw HTTP error text (e.g. sandbox-domain
  rejection wording) straight into the signup form's UI — fixed by
  logging the raw detail server-side only (`logger.warning`) and
  raising a generic user-facing message instead. Both fixes verified
  live: a headed-Playwright repro of the stuck-spinner bug (single
  network call, StrictMode on) now correctly shows the error state and
  redirect-on-success both work; a real Resend sandbox rejection
  (`@example.com` recipient) now surfaces "Failed to send the email.
  Please try again shortly." instead of the raw client-error string,
  while the full detail still lands in the container's structured logs.
  The full delete-account flow was verified end-to-end through the
  actual UI (Playwright: verify a seeded pending signup → land on
  `/dashboard` → click through to Settings > Account → type `DELETE` →
  confirm) — real `204`, redirected to `/`, and a direct Postgres check
  confirmed both the `users` and `tenants` rows were genuinely gone
  afterward, not soft-deleted. 361 backend tests passing throughout.
- **Phone login for Personal accounts** (2026-08-11) — done, deployed
  and verified live in both dev and prod. Firebase phone login
  previously only worked for Enterprise, since it resolved the tenant
  via a caller-supplied Organization subdomain before looking up the
  phone number within that tenant. Personal accounts have no subdomain
  field, and — unlike email, which Personal login handles via
  `derive_personal_subdomain(email)` recomputing the same deterministic
  hash at both signup and login with no DB lookup — a phone number
  can't use that trick: it isn't known at signup time at all (only
  added later via Settings > Profile), so there's no fixed value to
  hash into a subdomain up front. Solved with a small, deliberately
  narrow cross-tenant lookup: new `personal_phone_logins` table
  (`phone_number_e164` as primary key, `tenant_id`/`user_id` FKs, no
  RLS — same "must be resolvable before any tenant context exists"
  reasoning as `password_reset_tokens`), populated only for
  Personal-tenant users (`is_personal_subdomain()`, new helper next to
  `derive_personal_subdomain`) — Enterprise phone numbers are
  deliberately never written here, since the same E.164 number can
  legitimately exist under two different Enterprise tenants today
  (`users.phone_number_e164` is unique per `(tenant_id,
  phone_number_e164)`, not globally). `UpdateUserProfileService` writes
  through it (upsert on save, delete on clear/change, `ConflictError`
  if another Personal account already claims the number — a real
  identity conflict, not the same "just don't enable phone login yet"
  leniency `_to_e164`'s own unparseable-number case gets);
  `AuthenticateUserService.execute_phone`'s `subdomain` became optional
  and reads through it when blank, verifying the Firebase ID token
  *before* resolving the tenant now (Personal needs the phone number in
  hand before it can look anything up, unlike Enterprise which already
  has the subdomain). Account deletion
  (`SqlAlchemyAccountDeletionRepository`) got `PersonalPhoneLoginModel`
  added to its existing tenant-scoped delete loop, verified live (both
  dev and prod) that deleting a Personal account with a registered
  phone number leaves no orphaned row and no FK violation. Frontend:
  `PhoneLoginForm`'s Organization field is now conditional
  (`showOrganizationField` prop) rather than always-required, and
  `LoginPage`'s Email/Phone method toggle — previously gated to
  Enterprise only — now renders for both account types. 13 new backend
  tests (units for both services' new branches, integration tests for
  the real end-to-end phone-login-with-no-subdomain flow and the
  delete-cleanup case) — 374 backend tests passing, mypy clean
  (including a pre-existing, unrelated mypy false-positive in
  `account_deletion.py` fixed in passing — two separate `for model in
  (...)` loops reusing the same loop-variable name confused mypy's type
  narrowing across iterations; renamed one to `direct_model`).
  **A real, unrelated Resend config gap surfaced during this work**:
  dev's `backend/.env` still had `RESEND_FROM_EMAIL=onboarding@resend.dev`
  (Resend's shared sandbox sender, which only allows sending to the
  Resend account owner's own address) even after prod's copy had
  already been fixed to a verified `noreply@scaledbrain.com` sender
  during the previous feature's live verification — dev just hadn't
  needed a real signup email sent to a non-owner address since. Fixed
  in dev too, and confirmed via a real `200 OK` from Resend's API
  (previously a `403`). **Also surfaced: `docker compose up -d
  --force-recreate` resets a container to whatever was baked into the
  image at its last real `build`, silently discarding every file ever
  added via a one-off `docker cp` since then** — not just the most
  recent one. Dev's backend container had accumulated two migrations
  this way without ever being rebuilt; recreating it for the `.env`
  change above lost both at once (`alembic current` failed outright,
  `KeyError` on a revision the loaded history no longer referenced)
  until `docker compose build backend` (a real rebuild) was run.
  **A multi-round live debugging session chasing an apparent
  Personal-vs-Enterprise phone-login discrepancy in dev turned out to
  be a false lead, not a code bug**: the user got `auth/invalid-app-credential`
  from Firebase specifically on the Personal + Phone path while
  Enterprise + Phone succeeded, against the same real phone number.
  Ruled out, in order, with direct evidence at each step: a tainted
  reCAPTCHA risk score from an earlier automated Playwright verification
  attempt (a fresh incognito window reproduced the identical failure,
  ruling this out); an interaction-count-based reCAPTCHA risk theory
  (clicking around the page before retrying didn't change the outcome);
  a stale-widget-carryover theory from removing `LoginPage`'s old
  `if (option === "personal") setMethod("email")` reset (ruled out once
  the user confirmed every Personal attempt was a genuinely fresh page
  reload, which already guarantees a brand-new widget regardless). A
  full re-read of the current `PhoneLoginForm.tsx`/`lib/firebase.ts`
  end to end confirmed neither file's Firebase/reCAPTCHA call chain
  differs at all based on account type. The real explanation surfaced
  on its own moments later: Firebase returned the explicit
  `auth/too-many-requests` on a subsequent attempt against the same
  real number — its own abuse-rate-limiter, tripped by the sheer volume
  of automated-plus-manual attempts against one real number in a single
  session (the same class of finding as
  `feedback_subagent_browser_verification.md`'s existing "don't keep
  hammering the same test number" guidance, now confirmed to
  eventually surface as an explicit, unambiguous error rather than
  staying silently mysterious). No code change resulted from this
  investigation — the Firebase/reCAPTCHA client code was correct
  throughout, exactly as the unit/integration/DB-level live tests
  already indicated.
- **Terms of Service + Privacy Policy, required at signup** (2026-08-11)
  — done, deployed and verified live in both dev and prod. The app had
  no legal documents and nothing gated account creation on agreeing to
  any — a required consent checkbox now blocks both Personal and
  Enterprise signup until checked. **Explicitly communicated to the
  user and worth restating here**: this is solid, standard-form legal
  content accurately describing what the app actually does, not a
  substitute for real legal review — drafted by Claude, not a lawyer.
  Real consent is recorded, not just a client-side checkbox that proves
  nothing later: `PendingSignup` (`app/domain/identity/entities.py`)
  gained required `agreed_to_terms_at`/`terms_version`, stamped by
  `RequestPersonalSignupService`/`RequestOrganizationSignupService` at
  the moment the signup form is actually submitted (not passed in from
  the router — computed the same place `created_at`/`expires_at`
  already are). `VerifySignupService` carries both through to
  `RegisterTenantService.execute_with_hashed_password` (gained two new
  optional params, defaulting to `None` so the existing `/tenants`
  low-level test-setup primitive is untouched), which sets them on the
  created `User` (nullable there — existing accounts from before this
  shipped are honestly left unset, not backfilled with fabricated
  consent). `CURRENT_TERMS_VERSION` is a plain version-string constant
  in a new `app/domain/identity/legal_terms.py`, not a full
  versioning/re-consent system — enough for this scope, easy to bump
  later. `PersonalSignupRequest`/`OrganizationSignupRequest` gained a
  required `agreed_to_terms: bool` field with a validator rejecting
  `False` with a clear message rather than FastAPI's generic 422
  wording. New public routes `/terms` and `/privacy`
  (`frontend/src/features/legal/`, plain hand-styled content pages —
  no typography plugin installed — sharing a small `LegalPageLayout`),
  linked from a checkbox on `SignupPage.tsx` that disables the submit
  button until checked, for both forms. One real bug caught building
  the live-verification script itself, not by review: querying the
  RLS-protected `users` table via a raw, unscoped test session failed
  with `invalid input syntax for type uuid: ""` — `current_setting(
  'app.tenant_id', true)` returns an empty string rather than NULL in
  that context, and casting `''::uuid` errors; fixed by binding
  `set_tenant_context()` first, the same pattern every other
  tenant-scoped raw query in the test suite already uses. A second,
  unrelated flaky-test finding surfaced during this same live-test run
  (not fixed, out of scope for this feature): `_unique_test_phone_number()`
  in `test_identity_flow.py` only has 100 possible values (555-0100
  through 555-0199), which is a real, if rare, collision risk as the
  phone-login test suite grows — worth widening if it recurs. 375
  backend tests passing (2 new: reject-without-agreeing at both the
  schema-validator and full-request-integration level), mypy clean.
  Verified live via headed Playwright in dev (submit button genuinely
  disabled until checked, real signup request reaches the backend and
  creates a `pending_signups` row with a real `agreed_to_terms_at`
  timestamp once checked, the Terms link opens a real rendered page in
  a new tab) and via direct HTTP + Postgres checks against
  `scaledbrain.com` in prod (schema present, `agreed_to_terms: false`
  rejected with the custom message, `agreed_to_terms: true` creates a
  real `pending_signups` row with consent recorded).
- **support@scaledbrain.com email + welcome email + Platform Admin**
  (2026-08-13) — done, deployed and verified live in both dev and prod.
  Three related pieces of work from the same session. **(1)**
  `support@scaledbrain.com` now forwards to a real inbox via Cloudflare
  Email Routing (MX/SPF records auto-added by Cloudflare, destination
  address verified) — pure DNS/dashboard config, no code or repo
  changes. The one real gotcha: a freshly-forwarded message reliably
  lands in the destination's Spam folder on the first send (forwarded
  mail's envelope doesn't SPF/DKIM-align with the original sender), not
  a misconfiguration — fixed client-side with "Not spam" once, or a
  permanent Gmail filter rule. **(2)** A new post-verification welcome
  email (`"Welcome to Career Compass AI!"`, sent from a distinct
  `welcome@scaledbrain.com` identity, separate from `noreply@`'s
  verification/reset emails) fires at the end of `VerifySignupService.execute`
  — best-effort (a provider outage logs and continues, doesn't block the
  login that verification already earned). `EmailMessage` gained an
  optional `from_email` override so one `ResendEmailProvider` instance
  can send from multiple verified identities on the same domain without
  a second provider instance; `RequestPersonalSignupService`/
  `RequestOrganizationSignupService`/`RequestPasswordResetService` all
  now take an explicit `from_email` too, sourced the same way (see
  Platform Admin below), not just `VerifySignupService`. **(3) Platform
  Admin** — the first genuinely cross-tenant admin concept in this app,
  prompted by wanting `resend_from_email`/`resend_welcome_from_email` to
  be editable from a real UI instead of only via `.env` + a redeploy,
  then explicitly generalized on request into: a reusable
  `platform_settings` key/value store, and a real grant/revoke system
  so more than one person (potentially in different tenants entirely)
  can hold platform-admin access at different permission levels.
  Deliberately does **not** reuse the existing tenant-scoped RBAC engine
  (`require_permission`/`has_permission`/`roles`/`user_roles`) — that
  engine's role resolution is inherently scoped to the caller's own
  tenant via RLS, which is the wrong shape for "is this specific
  (tenant_id, user_id) a platform admin, regardless of which tenant
  they belong to." Instead follows the established
  "purpose-built table with no RLS at all" precedent
  (`personal_phone_logins`, `password_reset_tokens`) with two new
  global tables: `platform_admins` (tenant_id/user_id/email/full_name
  snapshot/`permission_codes` JSON list/granted_at/granted_by_user_id,
  unique per (tenant_id, user_id)) and `platform_settings` (key/value/
  description/updated_at/updated_by_user_id, unique per key) — neither
  gets `ENABLE`/`FORCE ROW LEVEL SECURITY`, same as `model_versions`/
  `prompt_versions`. Three permission codes
  (`app/domain/platform_admin/permissions.py` — a plain constant tuple,
  not a DB reference table, since there are only three and they never
  vary per tenant): `platform.settings.view`, `platform.settings.edit`,
  `platform.admins.manage`. New `require_platform_permission(code)`
  dependency (`app/api/dependencies.py`) is the cross-tenant sibling of
  `require_permission` — checks the caller's own grant directly by
  `(tenant_id, user_id)` from their JWT, no RLS-scoped role resolution
  involved. `PlatformAdminService.grant()` resolves a target account by
  email using the *exact* same subdomain-resolution login already uses
  (`derive_personal_subdomain(email)` for a bare email, an explicit
  subdomain for Enterprise) — binds tenant context just long enough to
  look the target user up, then writes to the RLS-exempt
  `platform_admins` table. A defensive check
  (`count_with_permission(PLATFORM_ADMINS_MANAGE) <= 1`) blocks
  revoking or downgrading the last remaining holder of
  `platform.admins.manage`, so the system can never end up with no one
  able to grant access back. 7 new endpoints under
  `/api/v1/platform-admin/*` (`GET /me` needs no permission — any
  authenticated user can ask "am I an admin," returning empty
  `permission_codes` if not; the rest are gated per-code).
  `resend_from_email`/`resend_welcome_from_email` are now resolved from
  `platform_settings` at request time (via `get_resend_from_email`/
  `get_resend_welcome_from_email` in dependencies.py, constructing a
  repository directly rather than through the later-defined
  `get_platform_settings_repository` — `Depends()` default arguments
  are resolved at function-*definition* time, so referencing a
  not-yet-defined function there would raise `NameError` at import),
  falling back to the static env value if no admin has ever edited it —
  `scripts/seed_platform_defaults.py` seeds the initial row from
  today's env value exactly once, never overwriting a real admin edit
  on reseed. New `PLATFORM_ADMIN_BOOTSTRAP_ACCOUNTS` env var (comma-
  separated `subdomain:email` or bare `email` entries) bootstraps the
  very first platform admin(s) at seed time — necessary because with
  zero admins granted, nobody could ever reach the admin page to grant
  the first one; idempotent, and silently skips (logs, doesn't error)
  any account that doesn't exist yet in that environment. Frontend: new
  Settings > Platform Admin page
  (`frontend/src/features/settings/SettingsPlatformAdminPage.tsx`,
  `/settings/platform-admin`) — a Settings key/value editor and an
  Admins list/grant/revoke panel, each section gated on the caller's
  own `permission_codes` (read via a new `usePlatformAdminMe()` hook
  hitting `GET /platform-admin/me`, not stored in the JWT/auth-store —
  deliberately always resolved fresh per load, not cached at login
  time, so a revoked admin's nav access disappears on their next
  navigation rather than surviving until next login). `nav-items.ts`
  gained a `STANDARD_SETTINGS_NAV_ITEMS` export (the existing three,
  minus Platform Admin) so `AccountPanelContent.tsx` can render the
  full list only for a caller with at least one `platform.*`
  permission, while `SETTINGS_NAV_ITEMS` itself still includes Platform
  Admin so `matchNavItem` resolves the right page title for someone who
  *does* have access.
  **Four real bugs caught building and live-verifying this, not by
  review**: (1) `docker compose -f infra/docker-compose.yml up -d`
  (single explicit `-f`, run from the repo root rather than `cd infra
  && docker compose up`) silently drops `docker-compose.override.yml`
  — which is what actually supplies `--reload` to the dev backend's
  uvicorn command — since Compose only auto-includes the override file
  when *no* `-f` flag is given at all. Recreating the container this
  way for an `.env` pickup (a legitimate, previously-documented need)
  quietly strips hot-reload for every code change afterward until the
  container is recreated correctly (`cd infra && docker compose up -d`,
  no explicit `-f`, matching `start-dev.ps1`'s own invocation) — a code
  fix can silently keep failing to take effect with zero error, which
  is exactly what happened mid-session here. (2) The `resend_send_failed`
  warning log only ever recorded `str(exc)` for an `httpx.HTTPStatusError`
  — which is a generic `"Client error '403 Forbidden' for url ...'"`
  message, **not** Resend's actual response body, despite an existing
  code comment claiming otherwise. This hid the real diagnosis of a
  welcome-email send failing with 403 for several debugging rounds (it
  turned out to be sending from the *wrong* address — the new
  `resend_welcome_from_email` setting wasn't reaching the container at
  all, for the exact `docker compose up` reason above — Resend's actual
  error, `"You can only send testing emails to your own email
  address..."`, immediately would have named the real sender in use).
  Fixed in `resend_provider.py` by catching `HTTPStatusError`
  specifically and logging `exc.response.text` — worth keeping this
  fix regardless of the specific bug that surfaced it. (3) Deleting an
  account that held a `platform_admins` grant (as either owner or
  granter) raised a raw `ForeignKeyViolation` 500 —
  `SqlAlchemyAccountDeletionRepository.delete_tenant` didn't know about
  either new table. Fixed: `PlatformAdminModel` added to the existing
  ordered direct-children delete loop (before `UserModel`);
  `platform_settings.updated_by_user_id` (nullable) is set to `NULL`
  for the deleted tenant's users rather than deleting the setting row
  itself, since a real platform-wide config value shouldn't vanish just
  because whoever last edited it also deleted their account.
  `platform_admins.granted_by_user_id` (NOT NULL) granting *someone
  else's* still-existing admin row is accepted as a known, undhandled
  edge case — same shape and same reasoning as the pre-existing
  `content_revisions.reviewed_by` gap this file's own docstring already
  documented — not expected to come up at this app's admin-count scale.
  New regression test:
  `TestDeleteAccount::test_delete_removes_platform_admin_grant`. (4)
  Deploying the frontend to prod for the first time since the previous
  session's "animated two-phase background wave" commit landed revealed
  that commit had shipped with 5 real TypeScript errors in
  `LandingPage.tsx` (`noUncheckedIndexedAccess` flagging
  `FLOCK_ROW_COUNTS[row]` as possibly-`undefined`, plus two genuinely
  dead constants left over from an earlier version of the animation) —
  invisible via `npm run dev` (Vite's dev server doesn't block on
  `tsc`), but a hard failure for `npm run build`, meaning prod's
  frontend image had been unbuildable since that commit without anyone
  noticing until this session's deploy. Fixed (a non-null assertion
  where the loop bound already guarantees the index is in range; the
  two dead constants deleted) — unrelated to Platform Admin itself, but
  found and fixed in the course of shipping it.
  Verified live end-to-end in dev via a real headless-Chromium
  Playwright run driving the actual UI (not just API calls): logged in
  as a real platform admin, edited `resend_from_email` and confirmed
  "Saved," reverted it, granted a second real account
  `platform.settings.view` through the real grant form, confirmed it
  appeared in the Admins list, revoked it through the real UI with its
  `ConfirmDialog`, and confirmed via direct Postgres queries that both
  the setting's final value and the post-revoke admin list matched
  exactly what the UI showed. (Caught one test-script-only gotcha along
  the way, already documented elsewhere in this file for Resume
  Intelligence but re-confirmed here: a hard `page.goto()` to an
  internal route wipes the in-memory access token, since
  `auth-store.ts` never persists it — client-side navigation only.)
  Also verified live: a full real personal-account signup +
  verification (via a real mailinator inbox, not a mock) showing both
  the verification email from `noreply@scaledbrain.com` and the new
  welcome email from `welcome@scaledbrain.com` arriving in the same
  inbox. 377 backend tests passing (277 unit + 100 integration, 1 new
  regression test), mypy clean across all 189 backend source files.
  Deployed to prod: migration `a3f8c1d92b47` applied, seed script run
  (bootstrapped `bcmaharana@gmail.com`'s existing Personal account as a
  full platform admin — the `scaledbrain` Enterprise tenant doesn't
  exist in prod yet, so that half of
  `PLATFORM_ADMIN_BOOTSTRAP_ACCOUNTS` correctly no-ops there for now),
  both backend and frontend images rebuilt and redeployed, health
  checked end-to-end.
- **Platform Admin follow-ups + Career Profile > Download Resume**
  (2026-08-13, same day) — done, deployed and verified live in both dev
  and prod. Three Platform Admin refinements requested after the first
  round of real usage, then a large new feature. **(1)** System Status
  moved from the Dashboard to Settings > Platform Admin, laid out
  side-by-side with Platform Settings (`SettingsPlatformAdminPage.tsx`:
  `grid lg:grid-cols-2` — Platform Settings + Platform Admins stacked in
  the left column, System Status alone on the right, so the second
  card's height never pushes the left column's own internal spacing
  around — an earlier version nested System Status *inside* the shared
  grid row itself, which left a large, confusing gap between Platform
  Settings and Platform Admins whenever System Status was the taller of
  the two). **(2)** Real gap found live: a grant with only
  `platform.settings.edit` (no `platform.settings.view`) hit "You don't
  have access to this page," since edit access didn't imply view
  access anywhere. Fixed by making `require_platform_permission` variadic
  with OR semantics (`app/api/dependencies.py`) — `GET
  /platform-admin/settings` now accepts either code — and mirroring the
  same OR logic in the frontend's own gate. **(3)** The permission
  checkbox list (pick any combination of the three codes) was replaced
  with a proper radio group of three ordered access levels — View, Edit
  (implies View), Manage (implies both, full access) — since the three
  codes were never really independent in practice; `LEVEL_CODES` in
  `SettingsPlatformAdminPage.tsx` is the one place that maps a level to
  its underlying code set, used identically by the grant form and each
  existing admin's row.
  **Download Resume**: from the Career Profile page (Master or any
  Target Role Profile — these are already fully independent profiles
  in this app, per Phase 2's design, so "download this specific
  profile's resume" needed no new tailoring/generation-from-Master
  logic, just rendering whichever profile is currently open), a new
  action bar (`ResumeDownloadBar.tsx`) generates a formatted `.docx` or
  `.pdf` resume, downloads it immediately, and saves it as *the*
  current resume for that profile — regenerating a format replaces the
  previous file for that format (never accumulates a history), the
  same model `CareerProfile.photo_url` already established. Three new
  nullable columns on `career_profiles`
  (`resume_docx_key`/`resume_pdf_key`/`resume_generated_at`, migration
  `c7e2f9a04d18`) back a persistent "View Word / View PDF" link shown
  on the profile page from then on. New `app/adapters/documents/`
  package: `resume_docx_builder.py` (python-docx — already a
  dependency, used today only for *reading* uploaded resumes; its
  `Document` API is bidirectional so no new dependency was needed to
  write one) and `resume_pdf_builder.py` (new dependency: `reportlab`,
  chosen over `weasyprint` specifically to avoid adding Pango/cairo/
  gdk-pixbuf system packages to the Docker image — reportlab is pure
  Python). Both builders share `resume_data.py`'s `ResumeData` bundle
  and mirror the exact "a description line starting with '• ' is a
  real bullet, everything else is a plain paragraph line" convention
  already used by the Career Profile page's own UI and the resume
  -extraction prompt, so a generated resume's bullet/paragraph shape
  matches what the person already sees on their profile. New
  `ResumeExportService` (`app/application/career_profile/`) gathers the
  profile + every child section + the owning `User` (for the name/
  contact header — `CareerProfile` itself has no name/email/phone,
  those live on `User`), builds the requested format, uploads it to the
  same private resumes bucket Resume Intelligence already established,
  and updates the profile's key fields. Storage keys, not URLs, are
  what's persisted — `GET`/`PATCH /career-profile` and the new `POST
  .../resume-export` all resolve a *fresh* presigned URL on every
  response (1 hour TTL, deliberately longer than
  resume_intelligence's own 300s single-use default, since this one is
  meant to sit on the page as a clickable link, not be used once
  immediately after upload) rather than ever storing a presigned URL,
  which would silently go stale. `PrivateObjectStorageRepository`
  (`app/domain/resume_intelligence/storage.py` — already documented as
  a deliberately generic, cross-domain-reusable port) gained an
  optional `download_filename` param on `get_presigned_url`, setting
  `ResponseContentDisposition` so opening the link downloads with a
  real name ("Jordan Rivera - Staff Engineer - Resume.docx") instead of
  the raw storage key/UUID.
  **A real bug caught live, not by review**: the very first generated
  download URL pointed at `http://minio:9000/...` — the backend's
  *internal* Docker endpoint, unreachable from any browser, silently
  broken despite a 200 response and a correctly-shaped URL. Root cause:
  boto3's presigned-URL signing bakes the request's `Host` into the
  SigV4 signature itself, and the existing single S3 client was
  constructed with `endpoint_url=OBJECT_STORAGE_ENDPOINT` (the
  internal address) for every operation, presigning included — the
  long-documented `OBJECT_STORAGE_ENDPOINT` vs `OBJECT_STORAGE_PUBLIC_URL`
  gotcha elsewhere in this file turned out to apply to presigned URLs
  too, not just the public-bucket `upload()` path that gotcha was
  originally written about. Fixed with a *second* boto3 client in
  `S3ObjectStorageRepository`, identical except constructed with
  `endpoint_url=OBJECT_STORAGE_PUBLIC_URL`, used only by
  `get_presigned_url()` — confirmed live afterward with a real `curl`
  against the returned URL showing `200`, the correct
  `Content-Disposition` header, and the correct file bytes.
  Also hit again this session: the now-twice-documented `docker compose
  -f infra/docker-compose.yml up` (explicit `-f`, run from the repo
  root) silently drops `docker-compose.override.yml`'s `--reload` —
  this cost a fresh migration file that had to be re-`docker cp`'d in
  after a container recreate wiped it. Both the migration and code are
  now baked into a real rebuilt dev image (`docker compose build backend`
  from `infra/`, not just `up`) specifically to stop relying on `docker
  cp` surviving future recreates.
  7 new unit tests for `ResumeExportService` (fake repositories +
  fake storage, real document builders — no database, no real object
  storage, matching this test suite's own established boundary: no
  existing test anywhere hits real MinIO, including Resume
  Intelligence's own upload-and-parse flow). 383 backend tests passing
  (1 pre-existing, documented flaky failure — the phone-number-collision
  test noted earlier in this file — confirmed unrelated by rerunning in
  isolation), mypy clean across all 194 backend source files. Verified
  live end-to-end via real headless-Chromium Playwright runs: generated
  both formats from a real Master profile, confirmed the persistent
  "View Word"/"View PDF" links survive a fresh client-side navigation
  (a real `GET /career-profile`, not just the mutation's cached
  response), and separately confirmed a Target Role Profile's generated
  resume gets its own independent file (own storage key, own filename
  including the role name) without touching the Master profile's.
  Deployed to prod: migration `c7e2f9a04d18` applied, backend +
  frontend images rebuilt, health checked end-to-end.
- **Resume-inclusion toggles + 3 new profile fields** (2026-08-14,
  same session as Download Resume) — done, verified live in dev; prod
  migration/rebuild not yet done. Two features requested together:
  (1) a per-section and per-item "include this in a generated resume?"
  toggle across the whole Career Profile page; (2) three new Settings >
  Profile fields — Visa Status (dropdown), LinkedIn Profile URL, Other
  Professional URL.

  **Toggle data model**: `include_in_resume BOOLEAN NOT NULL DEFAULT
  true` added to all 7 per-item orderable entities (Experience,
  Education, Certification, CareerGoal, CareerHighlight, KeyAchievement,
  PeerEndorsement) plus `CoreCompetency.include_in_resume` (inside the
  existing `core_competencies` JSON blob — no new column). Whole-section
  toggles live in a new `career_profiles.resume_section_toggles JSON
  NULL` column, keyed by the same section keys
  `CareerProfilePage.tsx`'s `SECTION_DEFS`/`section_order` already use —
  a missing key (including a profile that's never touched this at all)
  means "on," so no existing profile's resume output changes until
  someone actually flips a toggle. Migration `d8f3a5c17b62`. Every
  entity's `update()` endpoint/service/repository gained an
  `include_in_resume` param (reusing the existing per-item update flow
  rather than adding 8 new toggle-specific endpoints, matching how
  `CoreCompetenciesSection.tsx`/`CareerProfilePage.tsx` already resend
  unchanged fields alongside a real change); `create()`/`add()` paths
  were deliberately left untouched — new items rely on the entity's own
  Python-level `default=True`.

  **Two sections newly join resume generation**: Career Goals and
  Recommendations (Peer Endorsements) were never part of a generated
  resume before this (see the Download Resume entry above, which
  explicitly scoped them out) — added as real renderable sections in
  both `resume_docx_builder.py`/`resume_pdf_builder.py`
  (`_render_career_goals`/`_render_recommendations`, the latter using
  DOCX's built-in "Intense Quote" style / a custom indented reportlab
  style for the testimonial text) and `DEFAULT_RESUME_SECTION_ORDER`/
  `resolve_resume_section_order` in `resume_data.py`. `ResumeData`
  gained `career_goals`/`recommendations` fields;
  `ResumeExportService._gather()` now also fetches
  `CareerGoalRepository`/`PeerEndorsementRepository` (career_goals via
  `list_for_user`, since that entity is `user_id`-scoped not
  `career_profile_id`-scoped — shared across Master and every Target
  Role Profile, unlike everything else this service gathers) and
  filters every list two ways before handing it to the builders: drop
  items with `include_in_resume=False`, and drop the *entire* list if
  `resume_section_toggles` has that section's key set to `false`
  (`ResumeExportService._section_enabled`) — a section-off wins over
  any individual item's own toggle. Core Competencies gets the same
  treatment via a `dataclasses.replace()`'d profile view
  (`resume_profile`) passed to the builders, keeping the *actual*
  persisted profile (with its full, unfiltered `core_competencies`)
  intact for the `resume_docx_key`/`resume_pdf_key` update at the end
  of `generate()`.

  **Frontend**: new hand-rolled `Switch` component
  (`components/ui/switch.tsx`, no Radix — matches this app's existing
  minimal-dependency convention) plus a `ResumeIncludeToggle` wrapper
  (`features/career-profile/ResumeIncludeToggle.tsx`) used identically
  at both the section level (`SectionOrderProps` gained
  `resumeIncluded`/`onToggleResumeIncluded`/`resumeToggleDisabled`,
  computed once in `CareerProfilePage.tsx` and threaded through every
  `SECTION_DEFS` entry) and the per-item level (every one of the 7
  entity section components, plus each Core Competency chip — gated
  behind that section's existing `isEditMode` for the chips specifically,
  since chips are dense and already gate their pencil/X icons the same
  way; the 7 full-card sections show their per-item switch always,
  not edit-mode-gated, since toggling inclusion isn't itself an edit
  action). Placement and behavior were refined twice from live
  feedback during the build: the switch moved to be the *first* control
  in every action row (before Add/Edit/Clear), the redundant "Resume"
  text label next to it was dropped (the switch reads clearly enough on
  its own once it's first), it's vertically centered (`self-center`)
  against its taller sibling buttons, and its hover title reads "Toggle
  off to exclude this from the resume" / "Toggle on to include this in
  the resume" depending on current state. Settings > Profile's 3 new
  fields follow the existing form's exact pattern — Visa Status is a
  `<Select>` sourced from a new plain curated list
  (`lib/visa-status-options.ts`, the standard US work-authorization
  values, not `Intl.DisplayNames`-backed like country/language since
  there's no such registry for this), LinkedIn/Other Professional URL
  are plain `<Input type="url">` with no format validation (same
  permissive treatment as `credential_url` elsewhere in this app).
  `openapi-typescript`'s generated types made every request schema's
  `include_in_resume` field non-optional (a known
  has-a-default-so-it's-"required" behavior, not a bug in the OpenAPI
  spec itself, which correctly omits it from `required`) — every
  existing add/update call site across 9 components had to start
  explicitly sending it, which surfaced two more real spots doing the
  same field-preservation dance: `CoreCompetenciesSection.tsx` and
  `MySkillsSection.tsx`'s (skill-intelligence page) edit-dialog submits
  now look up and preserve the item's existing `include_in_resume`
  rather than silently resetting it to `true` on every edit.

  **A real, pre-existing concurrency bug was caught live while testing
  this feature, not by review**: a brand-new user's first Career Profile
  page visit fires roughly eight parallel section-list GET requests
  (experiences, educations, certifications, highlights, achievements,
  goals, target-roles, endorsements), each independently calling
  `CareerProfileService.get_or_create` — since none of them see an
  existing profile yet, more than one can race to `INSERT` the Master
  profile row, and the loser hit a raw, unhandled
  `psycopg.errors.UniqueViolation` on
  `uq_career_profiles_master_per_user` (or `..._target_role_per_user`
  for a Target Role Profile), surfacing as a genuine 500 to the browser
  — reproduced repeatedly via headless-Playwright runs against a fresh
  account, not a one-off fluke. This class of bug almost certainly
  predates this session's changes (nothing about the toggle feature
  touches `get_or_create`'s concurrency shape) but had never previously
  been exercised by any test or live-verification pass that happened to
  hit this exact "brand new user's very first page load" timing. Fixed
  in `SqlAlchemyCareerProfileRepository.create()`
  (`app/adapters/db/repositories/career_profile.py`): the `INSERT` now
  runs inside a SAVEPOINT (`session.begin_nested()`), and a caught
  `IntegrityError` matching `uq_career_profiles` is translated to a
  domain `ConflictError` — deliberately *not* a plain
  `await self._session.rollback()`, which would also discard the RLS
  tenant-context GUC (`set_config('app.tenant_id', ..., true)`, set
  once per request in `get_tenant_scoped_session` and transaction-local
  like `SET LOCAL`) and silently break RLS for every later query in the
  same request; a savepoint rollback undoes only the failed `INSERT`.
  `CareerProfileService.get_or_create()` catches that `ConflictError`
  and re-fetches via `get_by_user_id` to return the concurrent winner's
  row instead of raising. Regression test added
  (`TestGetOrCreateRaceRecovery` in `test_career_profile_service.py`,
  a fake repository that raises `ConflictError` on its first `create()`
  call after seeding the "winner"'s row directly, mirroring what a real
  losing request would see). Verified live afterward: 4 consecutive
  fresh-account Playwright runs against the real dev stack, zero
  console errors, zero 5xx responses (the same repro that had
  intermittently failed roughly half the time before the fix).

  **Also requested live, after the toggle feature was otherwise done**:
  the resume header's contact line (previously just `email | phone`)
  now also shows location (`city, state`), Visa Status, and LinkedIn URL
  with its `https://`/`https://www.` scheme+host prefix stripped (a
  bare `linkedin.com/in/name` reads cleaner in a resume header) — new
  shared `contact_line_parts()`/`_strip_url_scheme()` helpers in
  `resume_data.py`, used identically by both builders so the two
  formats' headers can't drift apart. 6 new unit tests
  (`TestContactLineParts`), verified live via a real generated DOCX
  (`admin@... | +1 415 555 0100 | San Francisco, CA | H-1B |
  linkedin.com/in/admintestuser`).

  418 backend tests passing (1 pre-existing, documented flaky failure —
  the same phone-number-collision test noted earlier in this file —
  confirmed unrelated by rerunning in isolation), mypy clean across all
  195 backend source files, frontend `typecheck`/`lint` both clean.
  Verified live end-to-end in dev via real headless-Playwright runs
  (fresh account → toggle a per-item switch off → toggle a whole
  section off → confirm both survive a brand-new login session, i.e.
  real Postgres persistence, not just client cache → save the 3 new
  Settings > Profile fields → confirm those persist the same way) and
  directly via HTTP (Settings > Profile round trip, resume generation
  respecting both toggle levels together). Deployed to prod later the
  same day (see the next entry), which is what finally applied
  `d8f3a5c17b62` there.
- **Account-recovery investigation + Platform Admin/Dashboard/Skill
  Intelligence fixes** (2026-08-14) — done, deployed and verified live
  in both dev and prod. A long single session, starting from a real
  incident: the user reported all profile data missing for both
  `bcmaharana@hotmail.com` and `bcmaharana@gmail.com` in prod.
  Root-caused via direct DB queries plus the real audit-event login
  trail (not guessed): `derive_personal_subdomain(email)`'s hash-based
  scheme (introduced by the Email-verification commit, `cde9183`,
  20:09 on 2026-08-10) was never backfilled onto the hotmail Personal
  tenant, which had been created *before* that commit under a literal
  `subdomain="personal"` — from that point on, Personal login for that
  email computed a completely different subdomain and could never
  resolve to it again, even though the tenant (and its real, actively-
  used profile data — 13 real logins, a real password reset, an hour
  of real profile editing on 2026-08-10) was still sitting untouched in
  the database. Fixed with a one-row `UPDATE tenants SET subdomain =
  ...` to the correct hash value — confirmed live afterward (user
  logged in and saw their real data). A second sub-investigation
  (whether a since-downloaded resume implied data had "moved" from one
  account to another) turned out to be dev/prod confusion, not a bug:
  extracting the actual `.docx` file's text and cross-referencing
  `resume_generated_at` timestamps against both databases showed the
  file came from a long-standing **dev** account (`scaledbrain`
  subdomain, since 2026-07-19) entirely unrelated to prod's empty
  same-named Enterprise account — the two are separate databases that
  happen to share a subdomain string. No code changes resulted from
  either investigation; both were pure data/forensics work using direct
  `psql` queries, real login-audit timestamps, and (for the resume
  file) `System.IO.Compression` to unzip and read `document.xml`
  directly.

  From there, four real follow-on fixes, each triggered by the user
  actually using the app and noticing something wrong — the standing
  pattern for this whole session, not a coincidence:

  1. **Platform Admin: same-email grants were indistinguishable.**
     Granting both a Personal and an Enterprise account under the same
     email (a direct consequence of the recovery above) showed two
     identical-looking rows in the Admins list. Fixed by snapshotting
     `subdomain` on `platform_admins` (migration `e1f4b8d67a52`, same
     "avoid a cross-tenant lookup" reasoning as the existing email/
     full_name snapshot) and labeling each row "Personal account" or
     "Enterprise · `<subdomain>`". While there: noticed the *existing*
     `full_name` snapshot goes stale forever once set (only refreshed
     when the grant itself is re-saved) — `UpdateUserProfileService`
     now refreshes any existing grant's `full_name` after every profile
     save, plus a one-time backfill for the rows that were already
     stale in both dev and prod.
  2. **Dashboard rebuilt.** The two Phase-0 placeholder cards (a raw
     health-check ping, a "signed in as" debug readout) had zero
     product value once System Status and the Right Nav identity box
     existed — user flagged this directly. Replaced with three real
     cards built entirely from data already fetched elsewhere (Career
     Profile summary, Gap Analysis, Resume Intelligence history) — no
     new backend endpoints — one row per profile (Master + each Target
     Role Profile), refined through several rounds of live feedback:
     a completeness percentage instead of a headline preview, per-role
     missing-skill counts instead of individual skill badges (renamed
     "Skill Gaps" → "Skill Intelligence" to match the actual page
     name), last-uploaded/last-downloaded resume per profile (renamed
     "Resumes" → "Resume Intelligence"), cards stacked vertically per
     explicit request. `useHealthCheck`/`health.ts` deleted as fully
     orphaned once nothing called it anymore.
  3. **Core Competencies/My Skills: comma-separated multi-add.** The
     existing Add dialog only ever created one competency per
     submission; typing `Python, SQL, AWS` created one literally named
     that. Now splits on comma, applied identically to both pages since
     they edit the same field — new `buildCompetenciesFromAddInput` in
     `lib/group-by-category.ts`. A blank category on a bulk add now
     defaults to the literal `"Unknown"` category (real, renamable) —
     the "Fully matched/N uncategorized" Dashboard messaging below
     exists specifically because this real user data has a lot of
     `"Unknown"`-tagged skills now.
  4. **Career Profile: state/DOM leaking across Master ↔ Target Role
     switch — two bugs, the second a regression from fixing the
     first.** Switching profiles is a client-side `?role=` search-param
     change, not a navigation, so no section component ever unmounted
     on switch. First report: leaving Core Competencies in edit mode on
     a Target Role Profile and switching to Master showed Master's Core
     Competencies already in edit mode — every scope-dependent
     component (`ProfileHeader`, `ExecutiveSummarySection`,
     `ResumeDownloadBar`, every reorderable section) now keys off scope
     to force a real remount, same pattern Resume Intelligence's review
     screen already uses. **That fix's first pass introduced a second,
     worse bug**: giving three sibling elements (`ResumeDownloadBar`,
     `ProfileHeader`, `ExecutiveSummarySection`) the exact same literal
     key broke React's reconciliation between them — reported live as
     the profile photo/header visibly duplicating and accumulating with
     every target-role click. Reproduced both bugs and confirmed the
     real fix (each sibling keyed uniquely) via an actual headless-
     browser session against a throwaway dev account — React's own
     "two children with the same key" console warning, and a photo-
     header count climbing 1→2→3→4→5 across clicks, both gone
     afterward.
  5. **Gap Analysis silently ignored target-role-specific
     competencies.** `GapAnalysisService` only ever read the Master
     Profile's `core_competencies` for every role's gap computation,
     never that specific role's own (Core Competencies became a
     genuinely per-profile field after Target Role Profiles were made
     fully independent, but this service was never updated to match).
     Reported live against the user's real data: "Senior Scrum
     Master/Team Coach" had ~38 required skills nearly all satisfied by
     competencies added directly to *that* target role's own profile,
     but showed almost all of them as missing, since Master's unrelated
     competency list barely overlapped. Fixed by unioning Master's
     competencies with the specific target role's own when computing
     "owned" skills — backward compatible, a role nobody's tailored
     stays Master-only. Verified live via a direct (read-only,
     non-destructive) API call against the real account this was
     reported on: the role now shows zero missing skills.

  Every fix in this session was verified live before being called
  done, not just reasoned about — direct `psql` queries against both
  the dev and prod databases throughout, and, for every frontend
  change, real headless-Chromium Playwright sessions driving the
  actual app (including two throwaway dev accounts created via the
  low-level `/tenants` primitive specifically for reproduction, each
  deleted via the real self-service `DELETE /identity/me` afterward —
  never left lying around). One reusable technique worth keeping: to
  verify a fix against a specific real user's account without ever
  touching their password, mint a short-lived JWT locally (dev's
  `JWT_SECRET_KEY` is a known placeholder) matching `IdentityClaims`'
  shape and call the real API directly — read-only, nothing persisted,
  no credential ever touched. 406 backend tests passing, mypy clean,
  frontend `typecheck`/`lint` clean throughout. `start-prod.ps1` also
  gained a wait-for-frontend-to-accept-connections step this session
  (separate, smaller fix, same day) so the Cloudflare Tunnel has less
  of a gap to log connection-refused errors into after a machine/Docker
  restart.
- **Phase 6 (Opportunity Intelligence) + Phase 7 (Learning Intelligence)**
  (2026-08-15) — done, verified live in dev; prod deploy not yet done.
  Built together, requested and planned as one combined round (see the
  plan's own file for the full design rationale) — four independent
  backend tracks plus a shared frontend pass.
  **Track A — job listings**: real Adzuna API integration
  (`app/adapters/job_listings/adzuna_provider.py`, plain httpx adapter,
  no SDK — same shape as `zen_quotes_provider.py`). Adzuna's free tier
  is rate-limited (~1,000 calls/month) with no job scheduler in this
  codebase to refresh in the background, so results are cached in a new
  global (no `tenant_id`/RLS) `job_listing_cache` table keyed by
  normalized `(role_query, location_query)`, 24h TTL checked at request
  time — a fresh-fetch failure serves stale cache rather than erroring
  if any exists. `GET /api/v1/opportunities/jobs?target_role_id=`
  resolves the search term from `TargetRole.role_name` and location
  from `User.city`/`User.state`. Verified live end-to-end: real listings
  with correct company/salary/category/posted_at parsing, confirmed
  cache-hit behavior (identical `fetched_at` on a repeat call within
  TTL) and cross-tenant isolation via two real JWTs.
  **Track B — career path**: the CIKG graph's first-ever role-to-role
  edge type, `role_progresses_to`
  (`app/domain/career_intelligence/entities.py`'s `RoleProgressesToEdge`)
  — deliberately a single edge type rather than mirroring Skill's three
  (`prerequisite_of`/`specializes`/`synonym_of`), since career ladders
  are simple linear progressions. Routed through the *existing*
  `ContentRevisionService` governance workflow as-is (five small
  additive edits: new `_DAG_EDGE_TYPES`/`_DIRECTED_ROLE_EDGE_TYPES`
  membership, a cycle-check branch, an `_apply_role_progresses_to`
  method, one constructor param) — no new governance mechanism, and the
  existing DAG cycle-detection (`graph_validation.would_create_cycle`)
  applies unchanged. New pure-logic `career_path_traversal.py` (BFS with
  actual path reconstruction, distinct from `graph_validation.py`'s
  reachability-only check). `CareerPathService` resolves a user's
  free-text `TargetRole.role_name` to a `CikgRole` via exact title match
  first, then `SearchService` as fallback — **on no match, returns
  `resolved=false` as a normal 200, never a dead end**, since free text
  can never guarantee a match even after content expansion.
  User explicitly chose to expand the CIKG role catalog now (over an
  Adzuna-derived shortcut or a low-coverage CIKG-only layer) — grew
  `CikgRole` from 13 to 43 rows and added `role_progresses_to` edges,
  one IC ladder + one management/alternate branch per each of the 5
  existing seed domains, documented in
  `docs/architecture/cikg-role-progressions-seed-data.md` and loaded via
  `scripts/seed_cikg_role_progressions.py` (idempotent, same
  hand-curated/no-draft-step precedent as `seed_cikg_mvp1.py`).
  **Real content-quality bug caught by the user, not by testing**:
  the first pass seeded 36 edges, 4 of which were speculative
  cross-functional "lateral pivots" invented purely to add graph
  cross-links (e.g. `Senior Software Engineer -> Enterprise Agile
  Coach`) — these produced misleading `career-path` output, since the
  upstream BFS treats every incoming edge as a real "path here," so
  Enterprise Agile Coach's "roles that lead here" showed the entire
  software engineering IC ladder. Fixed by removing all 4 (both from
  the seed script and the real dev DB rows directly — the script is
  additive-only, so editing it alone doesn't retract already-seeded
  edges), down to 32 genuine within-track edges. Kept `Journeyman
  Electrician -> Project Superintendent`, a real single-domain
  progression, not a speculative cross-track jump like the other 4.
  Real lesson, not just a one-off fix: only assert a
  `role_progresses_to` edge for a progression that's genuinely common
  knowledge within one career track — resist adding edges just to
  reduce isolated nodes. Also checked live whether a better external
  data source exists for this (the way Adzuna solved job listings) —
  it doesn't: O*NET/CareerOneStop (the closest free, authoritative
  option) models lateral "related occupations" for skill-based pivots,
  not seniority ladders, and doesn't even have separate occupation
  codes for e.g. "Software Engineer I" vs "Senior" — that leveling
  concept is internal-to-a-company, not something a labor-statistics
  database tracks. This is inherently curated content, same posture as
  the original skill catalog.
  **A real calibration bug caught live, not assumed**: the fuzzy-match
  fallback's `_MIN_MATCH_SCORE` was initially set far too low (0.05) —
  live testing showed a deliberately nonsense query ("Role 9") scoring
  ~0.40 via vector similarity against *every* seeded role (embedding
  noise, not real relevance), while a genuinely close match ("Senior
  Agile Coach" → "Enterprise Agile Coach") scored 0.89 — a real gap
  existed, just far higher than guessed; raised to 0.6 based on that
  real observed spread, not a priori. Verified live via the actual
  revision workflow (not direct SQL): proposed and approved a real
  `role_progresses_to` edge, then proposed its reverse and confirmed it
  was correctly blocked with `EDGE_APPROVAL_WOULD_CREATE_CYCLE` — same
  exit-criterion shape as MVP 2B's own skill-edge verification.
  **Track C — learning log**: standard 5-layer domain, `LearningItem`
  modeled directly on `CareerGoal` (flat, `user_id`-scoped, not tied to
  a Career Profile) — add/update/delete/move, reusing
  `app/adapters/db/reorder.py`'s centralized swap logic. New `/learning/items*`
  routes, `MoveRequest` reused from `career_profile.schemas` directly
  (cross-domain schema reuse, not a layering violation — DTOs only).
  **Track D — AI recommendations**: `LearningRecommendationService`
  turns `GapAnalysisService`'s existing `missing_skills` output into
  concrete suggested resources via the existing `LLMService.generate()`
  — no new gap-computation logic. Degrade-gracefully choice: persists a
  `status="failed"` row with `error_message` (Resume Intelligence's
  pattern), not a hardcoded fallback (Chat's pattern), since a canned
  reply would actively mislead here. Caching combines a 24h TTL *and* a
  `missing_skills_hash` staleness check — regenerates automatically the
  moment the underlying gap analysis actually changes, not just after
  the TTL — plus an explicit `force_regenerate` override
  (`POST /learning/recommendations/regenerate`). **A real token-budget
  bug caught live**: the first real generation attempt against an
  18-missing-skill role truncated mid-JSON (`output_tokens` hit the
  1200 cap exactly, confirmed via `ai_invocations`) and correctly
  persisted a `failed` row with a real, useful `error_message` — fixed
  by capping skills actually sent to the prompt at 12
  (`_MAX_SKILLS_PER_PROMPT`, the cache key still hashes the *full*
  missing-skills list so gaining/losing a skill beyond the cap still
  invalidates correctly) and raising the budget to 3000 tokens; verified
  live afterward with a real 12-skill generation succeeding cleanly.
  **Frontend**: two new permanent Left Nav items
  (`/opportunities` Opportunity Intelligence, `/learning` Learning
  Intelligence), each a single-file page matching
  `ResumeIntelligencePage.tsx`'s precedent, plus two new Dashboard
  cards (Opportunity Intelligence scoped to only the user's *first*
  target role, since job/path lookups are real external/graph calls,
  not free local computation, unlike the other Dashboard cards' full
  fan-out). New query hook files
  `api/queries/opportunity-intelligence.ts` /
  `learning-intelligence.ts` follow the established KEYS-const +
  useQuery/useMutation shape; `useGapAnalysis()` reused directly rather
  than re-fetched. `npm run build` and `typecheck`/`lint` all clean.
  **A second real bug caught live, unrelated to either track's own
  logic**: deleting an account with a target role that had cached
  recommendations raised a raw `ForeignKeyViolation` 500 —
  `learning_recommendation_sets.target_role_id` is a NOT NULL FK with
  no `ON DELETE CASCADE`, and `SqlAlchemyAccountDeletionRepository`
  didn't know about either new table yet, the same class of bug this
  file already documents for Resume/Platform Admin's own onboarding.
  Fixed by adding `LearningItemModel`/`LearningRecommendationSetModel`
  to its existing step-3 direct-delete loop, positioned before
  `target_roles` itself gets deleted; new regression test
  `test_delete_removes_learning_items_and_recommendation_sets`
  (real Postgres, real RLS — the raw verification INSERT/SELECT needed
  `set_tenant_context()` bound first, the same recurring gotcha this
  file already documents for the Terms-of-Service verification script).
  Verified live end-to-end via a real throwaway Enterprise account
  (created via the low-level `/tenants` primitive, deleted via
  `DELETE /identity/me` afterward) driven through a real headless-
  Chromium Playwright session: logged in through the actual login form,
  navigated via client-side nav (not `page.goto` — see the existing
  in-memory-token gotcha this file documents), added a real learning
  item through the UI, watched real Adzuna listings and a real
  multi-hop career path graph render, and watched a real AI-generated
  recommendation appear after adding required skills — zero console
  errors throughout. 438 backend tests passing (1 pre-existing,
  documented flaky failure — the same phone-number-collision test noted
  elsewhere in this file — confirmed unrelated by rerunning in
  isolation), mypy clean across all 220 backend source files. Dev
  backend image rebuilt from scratch (`docker compose build backend`)
  specifically so this session's several `docker cp`'d migrations don't
  silently evaporate on a future container recreate, per this file's
  own repeated warning about that gotcha.
- **Phase 6/7 follow-on: UI fixes, career-path content correction, Job
  Search Preference** (2026-08-15) — done, verified live in dev; prod
  rebuild/redeploy not yet done. Four rounds of real-usage feedback on
  the Phase 6/7 work above, same day.
  **(1)** Resume/Opportunity/Learning Intelligence pages each had a
  duplicate page-title/purpose block — `AppHeader` already renders this
  from `nav-items.ts`, so the extra `<h1>+<p>` in each page body was
  dead weight, caught directly by the user (who noted it had already
  slipped through once on Resume Intelligence). Removed from all three.
  **(2)** Opportunity Intelligence's target-role `<Select>` wasn't
  wrapped in a `Card` like every sibling section — wrapped in
  `<Card><CardContent>` to match.
  **(3) Career path content correction**: real usage surfaced
  `role_progresses_to` edges that read as fabricated cross-links rather
  than genuine progressions (e.g. "Enterprise Agile Coach" showing an
  unrelated engineering IC ladder as "roles that lead here"). Root
  cause: 4 of the ~36 seeded edges were invented purely to add
  cross-domain connectivity, not because they reflected a real career
  path. Removed
  (`Senior Software Engineer→Cloud Platform Engineer`,
  `Senior Software Engineer→Enterprise Agile Coach`,
  `Senior Financial Analyst→AML Compliance Officer`,
  `Senior Account Executive→Customer Success Manager`) from both
  `scripts/seed_cikg_role_progressions.py` and
  `docs/architecture/cikg-role-progressions-seed-data.md`, and deleted
  directly from the real dev database (the seed script is additive-only,
  so a script re-run alone wouldn't have removed already-seeded rows).
  One edge from the same original candidate list
  (`Journeyman Electrician→Project Superintendent`) was kept — a
  genuine, single-domain, directionally-correct progression, unlike the
  other four. Also fixed in passing: `_ENTITY_TYPE_PATTERN` in
  `api/v1/career_intelligence/schemas.py` was missing
  `edge:role_progresses_to` entirely, caught testing the revisions API
  live (not by review); and `CareerPathService._MIN_MATCH_SCORE` was
  recalibrated from an initial 0.05 to 0.6 after live testing showed
  embedding noise scoring ~0.40 for nonsense queries vs. ~0.89 for
  genuine matches — 0.05 was accepting nonsense matches as "resolved."
  **(4) Job Search Preference**: real usage raised a design question —
  job listings were using the profile's city/state with no way to
  search a different location or narrow by recency/distance/employment
  type. Extensive live testing against the real Adzuna API (not just
  reading their docs, which are JS-rendered) confirmed the actual
  filter surface: `max_days_old` (posted-date recency, tested values
  1/3/7), `distance` (radius in miles, tested 10/30/50/100),
  `full_time`/`part_time` (mutually exclusive — combining both in one
  request is a hard 400, not an OR), `contract`/`permanent` (same
  mutual-exclusion rule) — and confirmed Adzuna has **no** native
  remote/hybrid/on-site parameter, so that filter category from the
  original ask was deliberately dropped rather than built as a UI
  control with no backend effect. Landed as a Settings page
  (`/settings/job-search-preference`, 5th `SETTINGS_NAV_ITEMS` entry)
  per explicit user direction — filters live in one persisted place
  rather than as page-local, session-only controls, with a note + link
  on the Opportunity Intelligence page's Job Listings card pointing
  back to it. **Backend**: 5 new nullable `job_search_*` columns on
  `User` (location override + the 4 filter dimensions, `None` meaning
  "no preference"/"use profile location" — same pattern as
  `preferred_model_version_id`), a new
  `JobSearchPreferenceService` (get/update, validated against the
  exact live-confirmed value sets, `ValidationError` on anything else)
  and two endpoints (`GET`/`PATCH /opportunities/job-search-preference`).
  `job_listing_cache`'s unique constraint and cache-key lookup were
  both widened from `(role_query, location_query)` to include all 4
  filter dimensions (sentinel values `0`/`""` for "no preference," never
  `NULL` — Postgres treats every `NULL` in a UNIQUE constraint as
  distinct, so `NULL` sentinels would silently stop deduplicating).
  Migration `9f8c93952d56`. **A real Pydantic v2 gotcha hit writing the
  request schema**: `Field(pattern=...)` only validates `str` fields, not
  `int` — silently does nothing on an `int | None` field rather than
  erroring, so `max_days_old`/`distance_miles` use
  `Literal[1, 3, 7] | None` / `Literal[10, 30, 50, 100] | None` instead.
  **Frontend**: `SettingsJobSearchPreferencePage.tsx` — a location
  `<Input>` plus four `SegmentedControl` rows (the same visual pattern
  as `LoginPage.tsx`'s Personal/Enterprise and Email/Phone toggles:
  `bg-muted p-1 rounded-md` wrapper, `bg-card` + `shadow-sm` on the
  active option), each mapping a "No preference" option alongside the
  real Adzuna-confirmed values — deliberately not raw radio buttons,
  to match this app's existing toggle-group visual language rather than
  introducing a new control type. Saving invalidates every cached
  `["opportunities", "jobs", ...]` query so the next Opportunity
  Intelligence visit refetches under the new preference rather than
  showing stale results silently. 8 new unit tests
  (`test_job_search_preference_service.py`, fake `UserRepository`); the
  pre-existing `test_job_listing_service.py` needed updating too, since
  its fakes' `search()`/`get_by_search()`/`upsert()` signatures predated
  the 4 new filter params. 352 backend unit tests passing, mypy clean
  across all 221 source files; frontend `typecheck`/`lint`/`build` all
  clean. Verified live end-to-end via a real headless-Chromium
  Playwright session against a throwaway Enterprise account (created via
  the low-level `/tenants` primitive, deleted via `DELETE /identity/me`
  afterward): saved all 5 fields through the real Settings UI, confirmed
  every value survived a genuine logout/login round trip (not just
  client cache — a hard `page.reload()` was deliberately avoided, since
  it wipes the in-memory-only access token per this file's existing
  gotcha, so persistence was checked via a real fresh login instead),
  confirmed the note+link renders on the Job Listings card and
  navigates correctly, and separately confirmed via direct HTTP calls
  that a saved location/filter set actually changes which
  `job_listing_cache` row `JobListingService` resolves and that real,
  non-empty Adzuna results flow through end to end. Dev backend image
  rebuilt (`docker compose build backend`) to durably bake in migration
  `9f8c93952d56` alongside everything else from this session.
- **Job listings: relaxed-query fallback for compound/niche role
  titles** (2026-08-15, same day) — done, verified live in dev; prod
  rebuild/redeploy not yet done. User-reported: searching Job Listings
  with location "Philadelphia, PA" and every other filter at "No
  preference" returned zero results for nearly every target role except
  "Release Train Engineer." Root cause, confirmed via direct live calls
  against the real Adzuna API (not guessed): Adzuna's `what` param ANDs
  every word together, so a literal multi-word compound title only
  matches a posting containing that *exact* word combination — real for
  an established term like "Release Train Engineer" or "AI
  Transformation Leader," but near-impossible for a title this app's
  own free text/CIKG catalog produces, like "Enterprise Agile Coach" or
  "Delivery Lead / Program Delivery Manager." Also tried and rejected:
  Adzuna's `what_or` (OR semantics) returns thousands of mostly
  irrelevant results (tested live: "Senior Agile Coach" → 12,345 hits,
  top result "Technical Project Manager (Agile, Scrum) IV"); `what_phrase`
  (exact phrase) fails identically to plain `what`. Fixed with a
  text-only query relaxation in `JobListingService`
  (`_query_candidates`/`_strip_qualifiers`/`_QUALIFIER_WORDS`), not an
  Adzuna param change: try the literal role name first; if that returns
  zero results (not an error — a real API failure still falls back to
  stale cache/raises exactly as before), retry with the text before a
  `/` (for slash-separated compound titles), then with common
  seniority/scope qualifier words stripped (senior, lead, staff,
  enterprise, director, of, etc.), stopping at the first candidate that
  returns real results. Every fallback candidate was confirmed live
  against the real API before being trusted: "Senior Agile Coach" →
  "Agile Coach" (14 results), "Director of Agile Transformation" →
  "Agile Transformation" (23 results), "Delivery Lead / Program
  Delivery Manager" → "Delivery Lead" (459 results). The relaxation
  only ever fires after a genuine zero-result attempt and stops at the
  first non-empty candidate, so an already-working literal title (e.g.
  "Release Train Engineer," "AI Transformation Leader") makes exactly
  one provider call, same as before this fix. 4 new unit tests for
  `_query_candidates`'s pure candidate-generation logic plus 3 new
  service-level tests (`TestRelaxedQueryFallback`) using an extended
  `FakeJobListingProvider` that can return different results per query
  string; 2 pre-existing tests' call-count assertions updated from 1 to
  2 to reflect the new (correct) behavior of trying a relaxed candidate
  when a fixture legitimately returns empty. 351 backend unit tests
  passing, mypy clean. **A real deployment gotcha hit verifying this
  fix, not a code bug**: `job_listing_cache` is global (no `tenant_id`,
  shared across every tenant by design — see this feature's own
  original design note), so the *exact* zero-result rows the user's own
  testing had already written before this fix (role_query +
  location_query + filter-dimension key, 24h TTL) were still fresh
  enough to serve stale empty results to a brand-new verification
  tenant querying the identical role/location/filters — the code fix
  alone doesn't retroactively correct already-cached data. Fixed by
  deleting every zero-result row directly
  (`DELETE FROM job_listing_cache WHERE jsonb_array_length(listings::jsonb) = 0`)
  — safe, since this table is pure disposable derived cache, never a
  source of truth. Re-verified live afterward via a real throwaway
  Enterprise account and the user's exact reported target roles: all
  four previously-zero roles ("Senior Agile Coach," "Enterprise Agile
  Coach," "Delivery Lead / Program Delivery Manager," "Director of
  Agile Transformation") now return 14-20 real, relevant Adzuna
  listings each with location Philadelphia, PA and all other filters at
  "No preference," confirmed via direct HTTP calls against the actual
  `/opportunities/jobs` endpoint (not the raw Adzuna API). Dev backend
  image rebuilt (`docker compose build backend`) to bake in the fix.
  **If the same "no results" report recurs for a brand-new title this
  fallback doesn't relax correctly**, the fix is either widening
  `_QUALIFIER_WORDS` or purging that title's specific stale
  `job_listing_cache` rows (same command as above, or targeted by
  `role_query`) — not assuming the code fix itself needs to change
  without first checking whether it's actually just a stale-cache
  repeat of this same class of issue.
- **Footer chat composer: auto-growing textarea** (2026-08-16) — done,
  verified live in dev; prod rebuild/redeploy not yet done. The
  persistent "Ask Career Compass AI..." footer box was a fixed single
  line (`h-11`, `rows={1}`); requested to grow with a longer message
  instead of forcing everything onto one scrolled-within line. This
  touches a part of the app shell CLAUDE.md already documents as
  deliberately rigid — all four shell regions are `position: fixed`,
  sized off shared `--shell-*` tokens that the center `<main>` also
  reads for its own inset, specifically so the fixed regions and the
  scrollable center panel can never drift apart. Growing the composer
  meant growing the footer bar around it, which meant `<main>`'s bottom
  inset had to grow to match too — solved with the same "one JS-driven
  CSS variable, nothing can drift" pattern DesktopShell.tsx already uses
  for `--current-left-nav-w`/`--current-right-nav-w`, just driven by a
  `ResizeObserver` instead of toggle state. **`ChatComposerForm.tsx`**:
  the textarea's fixed `h-11` became `min-h-11` (a floor, not a fixed
  size); `autoResize()` resets to `height: auto` then sets it to
  `scrollHeight` clamped between that CSS min-height and
  `MAX_HEIGHT_LINES` (5) times it — deliberately a multiplier of the
  live-read CSS min-height (`getComputedStyle(el).minHeight`), not a
  hardcoded px cap, so both the floor and the ceiling scale the same way
  globals.css's existing mobile root-font-size scaling already does
  (verified live: 44px/220px desktop vs. 38.5px/192.5px at a mobile
  viewport, exactly a 0.875 ratio in both). Past the cap it scrolls
  internally (`overflow-y-auto scrollbar-hide`, both already-established
  conventions elsewhere in this app) rather than growing further. The
  form itself switched from `items-center` to `items-end` so the send
  button stays pinned to the last line as the box grows upward, not
  floating centered against a taller sibling. Sending a message resets
  the box by clearing the inline height style (falls back to the CSS
  `min-h-11` default) rather than recomputing anything — verified live
  this fires immediately on send, not after the AI response returns,
  since it happens synchronously right after `sendTurn()` is called, not
  in a callback. **`AppFooter.tsx`**: `h-[var(--shell-mobile-header-h)]
  md:h-[var(--shell-footer-h)]` became `min-h-...`/`md:min-h-...`
  (same floor-not-fixed change), plus a `ResizeObserver` on the footer
  element itself that publishes its real measured height to
  `document.documentElement` as `--current-footer-h` on every resize
  (written to `<html>`, not the footer's own subtree, since `<main>` in
  either shell is a sibling of the footer, not a descendant of it).
  **`DesktopShell.tsx`/`MobileShell.tsx`**: `<main>`'s
  `bottom-[var(--shell-footer-h)]` /
  `bottom-[var(--shell-mobile-header-h)]` became
  `bottom-[var(--current-footer-h,var(--shell-footer-h))]` /
  `...,var(--shell-mobile-header-h))]` — the CSS comma-fallback syntax
  covers the brief instant before the `ResizeObserver`'s first
  measurement lands (in practice imperceptible, since the observer is
  wired in a `useLayoutEffect`, which runs before the browser paints).
  No change was needed to `AppFooter`'s own `items-stretch`
  (mobile)/`items-center` (desktop) — both already re-center/re-stretch
  correctly as the row's content grows, with no explicit height math
  required beyond the floor-not-fixed swap. Verified live via real
  headless-Chromium Playwright runs at both a desktop (1400px) and a
  mobile (390px) viewport against a throwaway Enterprise account: typing
  a short message keeps the original single-line height; typing a long,
  multi-line message grows the textarea, the footer bar, and moves
  `<main>`'s bottom edge up in lockstep (confirmed via real
  `getBoundingClientRect()` measurements, not just visual inspection);
  typing enough lines to exceed the cap confirmed internal scrolling
  kicks in (`scrollHeight > clientHeight`) rather than growing past it;
  sending the message confirmed the box drops straight back to its
  original single-line height. Zero console errors throughout, both
  viewports. `typecheck`/`lint`/`build` all clean.
- **Interview Preparation** (2026-08-16) — done, verified live in dev;
  prod migration/rebuild not yet done. A new permanent Left Nav item
  (`/interview-prep`, 7th entry) for building interview-readiness
  content, scoped either to the Master profile (generic) or a specific
  Target Role — the exact same nullable `target_role_id` split
  CareerProfile itself uses, implemented as a page-local `?role=`
  search param (not the full `ProfileScopeProvider` Context built for
  Career Profile's ~8 section components — this page only has two).
  Two new domains, both genuinely new tables (not a filter/view over an
  existing one): **`InterviewTopic`** (name, an optional free-text
  `section` grouping label — same "just a string on each item, no
  separate entity" pattern `CoreCompetency.category` already
  established — discussion notes, an optional image) and
  **`InterviewQuestion`** (question text, the user's own manual answer,
  an AI-generated answer, labeled `{url, label}` reference links stored
  as a JSON column — same nested-value-in-JSON-blob pattern
  `CareerProfile.core_competencies` uses — and an optional link to one
  of the scope's topics). Both reorderable via the existing
  `app/adapters/db/reorder.py` (`move_item`/`next_display_order`)
  every other orderable entity in this app already shares — no new
  reordering mechanism. `target_role_id` on both, and `topic_id` on
  `InterviewQuestion`, are all `ON DELETE SET NULL` (same precedent as
  `LearningItem.target_role_id`) — deleting a target role or a topic
  un-links rather than destroys dependent content.
  **AI answer generation** (`InterviewAnswerService`, a new
  `interview_answer_generation` AI Platform use-case seeded the same
  idempotent-if-unchanged way `learning_recommendations` already is):
  read-only/regenerate-only by design (confirmed with the user before
  building) — never auto-editable, never auto-regenerated, only ever
  fires on an explicit Generate/Regenerate click. Grounded in whatever
  real context exists: the target role's name (if scoped), the
  relevant profile's headline/core competencies (Master's, or that
  specific Target Role Profile's if scoped — reuses
  `CareerProfileService.get_or_create` exactly as every other caller
  does), and — a genuinely new grounding source, not used anywhere else
  in this app — the linked Topic's own `discussion` notes, if the
  question has one. A failed regenerate persists `ai_answer_status="failed"`
  with the real error message but deliberately does **not** erase a
  previously-good `ai_answer` — same "canned/synthetic fallback would
  actively mislead" reasoning as Learning Recommendations, applied in
  the other direction here (a bad retry shouldn't destroy a good prior
  answer). Editing a question's text clears its stale AI answer back to
  "never generated," since old wording's answer no longer necessarily
  fits.
  **Topic images** go in the **private** object storage bucket (the
  user's own explicit choice over the simpler public-profile-photo
  pattern) — reuses `PrivateObjectStorageRepository`/`S3ObjectStorageRepository`
  exactly as Resume Intelligence already does, no new storage adapter or
  bucket. Verified live: the presigned URL a topic response returns
  resolves `200`, the same object's raw un-signed URL `403`s.
  **Table of Contents**: a page-local grouping helper
  (`lib/group-interview-topics-by-section.ts`) mirrors
  `groupCompetenciesByCategory`'s exact section-ordering logic
  (first-appearance order, a trailing "Ungrouped" bucket for topics with
  no section) rather than reusing that helper directly, since it's typed
  specifically to Core Competencies. Every Topic/Question card gets a
  stable DOM id; clicking a Table of Contents entry calls
  `scrollIntoView({ behavior: "smooth" })` — pure frontend, no new
  endpoint. **A genuinely new UI pattern for this app**: each Topic is
  individually collapsible (not just the whole section, which every
  existing `CollapseToggle` usage in this codebase was — see
  `TargetRoleSkillsSection.tsx`) — tracked as an inverted `collapsedIds`
  `Set<string>` in local state (a topic is expanded unless its id is in
  the set), so a newly-added topic is expanded by default with no
  seeding step needed, and no reactive-resync risk since the set only
  ever grows/shrinks from explicit user clicks.
  Account deletion: `InterviewTopicModel`/`InterviewQuestionModel`
  added to the existing tenant-scoped delete loop; `TenantDeletionArtifacts`
  gained `interview_topic_image_keys`, cleaned up from the private
  bucket the same best-effort way `resume_file_keys` already is.
  27 new backend unit tests (fake repositories/storage/LLM, no database,
  no real object storage or LLM calls — same fake-repository standard
  every other domain's tests already meet), full 375-test suite passing,
  mypy clean across all 233 backend source files. Frontend
  `typecheck`/`lint`/`build` all clean. Verified live end-to-end via a
  real headless-Chromium Playwright session against a throwaway
  Enterprise account (created via the low-level `/tenants` primitive,
  deleted via `DELETE /identity/me` afterward): added three topics (two
  sharing a section, one ungrouped) and confirmed the section-grouped
  rendering, uploaded a real image and confirmed it renders via a real
  presigned URL, added a question linked to a topic, saved a real manual
  answer, generated a real AI answer via Ollama grounded in the
  candidate's actual background (content differed meaningfully between
  a role-scoped and a generic question, confirmed by inspecting the
  actual output text), added a labeled reference link and confirmed it
  renders as a real external link, reordered questions and confirmed the
  order swap persisted, clicked a Table of Contents entry and confirmed
  the page actually scrolled, switched scope between Master and a Target
  Role and confirmed the topic lists are genuinely independent in both
  directions, zero console errors throughout. Separately verified via
  direct HTTP calls: a second throwaway tenant's `GET` for topics/
  questions returns empty (RLS isolation) and a cross-tenant `PATCH`
  attempt against a real topic id from the first tenant correctly 404s
  (not-found-not-forbidden, this app's standing convention) rather than
  leaking a 403 that would confirm the row's existence.
- **Interview Preparation enhancements** (2026-08-16, same day) — done,
  verified live in dev; prod not yet deployed. Several rounds of direct
  user feedback after using the feature above for real, landed together:
  **(1) True single-open accordions, not independent per-item toggles**:
  both Topics and Questions changed from an inverted `collapsedIds:
  Set<string>` (expanded-by-default) to `expandedId: string | null`
  (collapsed-by-default, only one open at a time — opening one now
  closes whatever else was open). **(2) Answer UX**: "Your Answer"/"AI-
  Suggested Answer" sub-cards changed from a side-by-side `md:grid-cols-2`
  to a vertical stack; the manual-answer Textarea+Save-button-always-
  visible pattern became readonly-by-default (`max-h-48 overflow-y-auto
  scrollbar-hide` display) with an Edit button that swaps in the Textarea
  + Save/Cancel, saved answer text also gained the same bounded-scroll
  treatment; labels changed to "Question:"/"Answer:" (prefixed directly
  on the line, not a separate heading). **(3) Primary interaction moved
  to the whole card header**, not just the Hide/Show icon — the header
  row (title text plus the surrounding flex container) is now itself
  `cursor-pointer` with an `onClick` toggle, while nested interactive
  elements (`MoveButtons`, Edit/Delete, the `CollapseToggle` itself)
  each wrap their own `onClick` in `e.stopPropagation()` so a click on
  those doesn't also fire the card toggle underneath. `CollapseToggle`
  itself stayed as a secondary, always-available affordance next to the
  primary click-anywhere-on-header behavior, not removed.
  **(4) Nested under Learning Intelligence, not a top-level Left Nav
  item** — `/interview-prep` was pulled out of the top-level `NAV_ITEMS`
  and nested as `children` on the Learning Intelligence entry
  (`nav-items.ts`'s `NavItem` interface gained `children?: NavItem[]`,
  one level deep only). `DesktopShell.tsx` renders a chevron
  expand/collapse toggle per item with children (`expandedBranches:
  Set<string>`); `MobileNavMenu.tsx` renders children indented,
  always-visible under an open dropdown (no separate expand state
  needed there — the whole dropdown is already the "expanded" state).
  A single `useEffect` keyed on `location.pathname` drives both
  directions of branch expand/collapse together: auto-expands the
  parent when the active route is it or one of its children, and
  auto-collapses any branch that *isn't* the active one — landing
  directly on `/interview-prep` (a bookmark, a page refresh) correctly
  shows it already expanded, and navigating to any unrelated page
  correctly collapses it back. **(5) Last-visited-scope persistence**:
  `localStorage` (this app's first real use of it — previously only
  referenced in a comment about the auth token *deliberately not* using
  it) under `"interview-prep-last-scope"`, storing the literal string
  `"master"` as an explicit sentinel value (not just an absent key) so a
  bare landing can tell "Master was the last scope, deliberately" apart
  from "no preference recorded yet" — both render identically (no `role`
  URL param) but only the former should ever override some other stale
  stored value. An explicit `?role=` already in the URL (a shared link,
  a bookmark to a specific Target Role's prep page) always wins over the
  stored preference; only a *bare* `/interview-prep` landing (the nav
  link itself always points there with no param) falls back to storage.
  Both reads/writes verified live via real headless-Chromium Playwright
  sessions across all five enhancement rounds — accordion single-open
  behavior, the click-anywhere-on-header toggle (including confirming
  nested buttons don't double-fire it), the nav branch auto-expanding on
  direct landing and auto-collapsing on navigation away, and the scope
  restoring correctly after a fresh page load. `typecheck`/`lint`/`build`
  all clean throughout; no backend changes were needed for any of these
  five (frontend-only).
- **Interview Preparation: scope label, per-scope counts, TOC force-open**
  (2026-08-16, same day) — done, verified live in dev; prod not yet
  deployed. Three more rounds of direct feedback. **(1)** The scope
  picker's label changed from "Scope" to "Current Scope," restyled to
  match the Table of Contents section label exactly
  (`text-xs font-semibold uppercase tracking-wide text-muted-foreground`,
  overriding `Label`'s own default `text-sm font-medium` via `cn`'s
  `twMerge` conflict resolution) after the user asked for the same
  visual treatment as that other section header. **(2) Per-scope
  topic/question counts**: a new backend
  `InterviewPrepSummaryService` (`app/application/interview_prep/interview_prep_summary_service.py`)
  computes, live per request (no batch job — same "reasonable at this
  app's per-user data volumes" precedent as CIKG's
  `knowledge_quality_score`), topic/question counts across Master +
  every Target Role, returning only scopes with at least one artifact —
  an empty scope is deliberately excluded as noise, not shown as
  "0 topics, 0 questions." New `GET /interview-prep/summary` endpoint,
  wired the same thin-router way as every other endpoint in this
  domain; every topic/question create and delete mutation
  (`api/queries/interview-prep.ts`) now also invalidates the summary
  query so the counts stay live without a manual refresh. Rendered as a
  small text row directly below the scope `<Select>` on
  `InterviewPrepPage.tsx` (e.g. "Master: 2 topics, 1 question"),
  visually distinct from — but formatted the same "Role: N topics, M
  questions" shape for — every scope that has content. **(3) Table of
  Contents entries now actually open the corresponding card, not just
  scroll to its (collapsed) location**: the accordion state
  (`expandedId`/`setExpandedId` for both Topics and Questions) was
  lifted out of `InterviewTopicsSection.tsx`/`InterviewQuestionsSection.tsx`
  and up into `InterviewPrepPage.tsx`, passed down as props (`Dispatch<SetStateAction<string
  | null>>`) so the page's own TOC click handlers can drive the same
  state the section components toggle internally — a TOC click calls
  `setExpandedId(id)` directly (force-open) rather than going through
  each section's own toggle-if-already-open logic, so clicking a TOC
  entry for an already-open card correctly leaves it open instead of
  closing it, verified live as its own explicit check. Scrolling happens
  via a `scrollToAfterPaint()` helper (`InterviewPrepPage.tsx`) using a
  double `requestAnimationFrame` after the state update, since a single
  frame can still fire before the browser has actually painted the
  newly-expanded card's layout. `typecheck`/`lint`/`build` clean;
  backend: 4 new unit tests (`test_interview_prep_summary_service.py`,
  fake repositories, no database) plus the full 383-test backend suite
  passing, mypy clean across all 234 source files. Verified live via a
  real headless-Chromium Playwright session against a throwaway
  Enterprise account: confirmed the relabeled/restyled scope picker,
  confirmed no summary row renders with zero content, added two topics
  sharing a section plus one question and confirmed the summary
  correctly read "Master: 2 topics, 1 question," clicked three different
  TOC entries in sequence and confirmed each force-opened its own card
  while the single-open accordion still correctly closed whichever else
  was open, and confirmed re-clicking an already-open entry's TOC link
  didn't close it — zero console errors throughout.
- **Interview Preparation: rich text editing** (2026-08-16, same day) —
  done, verified live in dev; prod not yet deployed. The last of the
  day's four Interview Prep rounds — explicitly flagged as a real
  architectural fork before building (new dependency vs. this app's
  "no heavy UI kit" convention, storage-format change from plain text
  to HTML, XSS/sanitization implications, which fields) rather than
  assumed; the user chose a hand-rolled contenteditable toolbar (not a
  library like Tiptap) applied to both `InterviewQuestion.manual_answer`
  and `InterviewTopic.discussion`.
  **Frontend**: new `RichTextEditor`/`RichTextDisplay`
  (`frontend/src/components/ui/rich-text-editor.tsx`) — a Bold/Italic/
  5-swatch-color toolbar driving a plain `contentEditable` div via the
  deprecated-but-universally-supported `document.execCommand`, matching
  Dialog's own "no Radix, no heavy UI kit" precedent rather than adding
  a real editor library. Wired into both the topic Add/Edit dialog's
  Discussion field and the question's inline Answer edit, replacing the
  plain `Textarea`/`whitespace-pre-line` display each previously used.
  **Backend**: every write is re-sanitized server-side regardless of
  what the client sends — a contenteditable div can hold arbitrary HTML
  via paste or a modified client, so the raw HTML is never itself the
  security boundary. New `app/core/rich_text.py`
  (`sanitize_rich_text()`) uses `bleach` (new dependency,
  `bleach[css]>=6.1,<7.0` + `types-bleach` for mypy strict) with a
  narrow allowlist (`b`/`strong`/`i`/`em`/`u`/`span`/`div`/`p`/`br`
  tags, `style` only on span/div/p, `color` the only allowed CSS
  property via `CSSSanitizer`) — called from
  `InterviewQuestionService.update()` and both
  `InterviewTopicService.add()`/`update()` before persisting. A new pip
  dependency meant a real Docker image rebuild
  (`sync-dependencies.ps1`, not just a code edit) for the dev backend
  container to actually have `bleach` installed — confirmed via a
  direct `curl` PATCH with a `<script>`/`<img onerror>`/
  `javascript:`-href payload against the rebuilt container returning
  the correctly-stripped-but-`<b>`-preserved result.
  **Two real bugs found live, not by review, both against the actual
  UI (not just the sanitizer in isolation)**:
  (1) **Reversed-text cursor-reset bug**: `RichTextEditor` was
  originally wired via `dangerouslySetInnerHTML={{ __html: defaultValue
  ?? "" }}`, and both call sites naturally passed their own
  onChange-updated state straight back in as `defaultValue` (e.g.
  `defaultValue={form.discussion} onChange={(html) => setForm({
  ...form, discussion: html })}`) — exactly the reactive-resync
  anti-pattern this file already documents elsewhere for other
  components, just not one anyone had connected to a contenteditable
  before. Since `dangerouslySetInnerHTML`'s `__html` string differs on
  every keystroke, React reassigns the div's `innerHTML` on every
  keystroke too, which resets the browser's caret to position 0 — so
  each subsequent character typed at the (reset) start instead of the
  actual cursor position, silently reversing the whole string. Caught
  live via a real headless-Chromium Playwright session, not assumed:
  typing "Bold discussion text" round-tripped through the real API as
  `"txet noissucsid dloB"`. Fixed by seeding the DOM exactly once via a
  mount-only `useEffect` (`el.innerHTML = initialValueRef.current`)
  instead of a reactive JSX prop — later `defaultValue` prop changes
  are now simply never looked at again, same "must remount via `key`
  to pick up a different value" contract this app's other
  initialize-once components already follow. Two regression checks
  (confirming the specific reversed strings do NOT appear) were added
  to the live verification and kept passing on every subsequent rerun.
  (2) **Color formatting silently disappearing on save**: Chromium's
  default `execCommand('foreColor', ...)` wraps the selection in a
  legacy `<font color="...">` tag, not a `<span style="color:...">` —
  and `<font>` isn't in the sanitizer's allowlist, so `bleach.clean()`
  correctly-per-its-allowlist stripped the tag entirely (keeping the
  text, losing all color), meaning a user's color formatting vanished
  completely and silently on save, with no error anywhere. Caught live
  via the real save-then-refetch round trip showing plain text where
  colored text was expected. Fixed by calling
  `document.execCommand('styleWithCSS', false, 'true')` once before
  every toolbar command in `RichTextEditor`'s `exec()`, which makes
  Chromium emit `<span style="color:...">` instead — verified live
  afterward via the real toolbar button (not a bypassed direct
  `execCommand` call in the test script) producing a `<span
  style="color: rgb(220, 38, 38)">` that survives the full save/fetch
  round trip.
  6 new backend unit tests (2 in `test_interview_question_service.py`,
  3 in `test_interview_topic_service.py`, confirming `<script>`/
  `<img onerror>` get stripped and disallowed CSS properties like
  `background` get dropped while `color` survives — exact bleach output
  strings verified by actually running the sanitizer, not guessed),
  full 382-test backend suite passing, mypy clean across all 235
  backend source files (`bleach`'s type stubs made this a genuine
  `--strict` pass, not a suppressed import). Frontend
  `typecheck`/`lint`/`build` clean. Verified live end-to-end via a real
  headless-Chromium Playwright session against a throwaway Enterprise
  account (created via the low-level `/tenants` primitive, deleted via
  `DELETE /identity/me` afterward, four full create/verify/delete
  cycles across this round alone as bugs were found and fixed):
  confirmed the Bold toolbar button exists and produces real `<b>`
  markup that survives the save/fetch round trip, confirmed the color
  swatch produces a real `style="color:..."` span that survives the
  same round trip, confirmed neither the topic discussion nor the
  question's manual answer come back reversed, confirmed the answer
  editor correctly returns to readonly display (no stray Save/Cancel
  buttons) after saving, and separately confirmed via direct `curl`
  that a real XSS payload (`<script>`, `<img onerror>`, a
  `javascript:` href) sent straight to the API is stripped down to
  `"<b>Bold</b>alert(document.cookie)click"` — zero console errors
  throughout every run.
- **Interview Preparation: rich text order-dependence fix + Bullet
  list / Indent / Outdent** (2026-08-16, same day) — done, verified
  live in dev; prod not yet deployed. Reported directly by the user
  after using the rich-text editor for real: "Bold is working fine...
  but color and italics doesn't have the effect after I save."
  **Root cause, confirmed live via a bare-Chromium `execCommand` probe
  before touching any code** (not guessed): `document.execCommand
  ('styleWithCSS', false, 'true')` — added earlier the same day to fix
  color silently disappearing (see the previous status entry) — sets a
  **global, persistent mode for the whole document**, not a per-command
  flag. Once *any* click enabled it, *every later command in that same
  page session* (bold, italic — even on a different question's editor
  entirely) also started emitting `<span style="font-weight:...">` /
  `<span style="font-style:...">` instead of semantic `<b>`/`<i>` tags —
  and since the sanitizer's CSS allowlist only permitted `color`/
  `margin` (see the previous entry), those got silently stripped. Which
  formats "worked" was purely a function of **click order within a
  session**, not which button was clicked — exactly matching the user's
  confusing, seemingly-inconsistent report, and confirmed reproducible
  via a direct Playwright probe against the real component before any
  fix was applied. **Fix**: `RichTextEditor`'s `exec()`
  (`frontend/src/components/ui/rich-text-editor.tsx`) now sets
  `styleWithCSS` explicitly on every call — `true` only for `foreColor`
  (no semantic tag exists for arbitrary color), `false` for everything
  else — making the produced markup deterministic regardless of click
  order. A related wrinkle caught by the same probe: combining two
  formats on one selection (e.g. select bold text, then apply color)
  produces a *single* tag carrying both — `<b style="color:...">`, not
  nested tags — which the sanitizer's `_ALLOWED_ATTRIBUTES` (previously
  `style` allowed only on `span`/`div`/`p`/`blockquote`) was silently
  stripping the `style` off of, since `<b>` wasn't in that dict; bold
  survived, color quietly vanished. Fixed by allowing `style` on every
  inline formatting tag (`b`/`strong`/`i`/`em`/`u`/`span`/`div`/`p`/
  `blockquote`), not just the block-level ones.
  **Same round, requested together**: Bullet list / Indent / Outdent
  toolbar buttons (`List`/`IndentIncrease`/`IndentDecrease` from
  lucide-react), backed by `execCommand('insertUnorderedList'/'indent'/
  'outdent')`. The sanitizer allowlist
  (`backend/app/core/rich_text.py`) was extended to match Chromium's
  *actual* probed output, not a general-purpose HTML allowlist:
  `insertUnorderedList` emits plain `<ul><li>`; `indent` while already
  inside a list nests another bare `<ul>` directly (no intervening
  `<li>` — unusual but real, kept as-is); `indent` outside a list wraps
  in `<blockquote style="margin: 0 0 0 40px; border: none; padding:
  0px;">` — only `margin` was added to the CSS allowlist (not
  `border`/`padding`), since a bare `<blockquote>`'s UA-default
  border/padding is already harmless and those two properties weren't
  load-bearing for the indent effect itself, confirmed by checking the
  sanitized output actually still renders indented. Tailwind's
  Preflight reset strips `<ul>`/`<li>`'s default `list-style`/padding,
  so bullets wouldn't otherwise render at all — restored via a shared
  `RICH_TEXT_CONTENT_CLASSES` constant (`[&_ul]:list-disc [&_ul]:pl-5
  [&_li]:my-0.5`, plus a subtle left border on `<blockquote>` for visual
  indent clarity) applied identically to both the live editor and
  `RichTextDisplay`'s readonly rendering, so what's typed matches what's
  shown after save.
  14 new backend unit tests (`tests/unit/test_rich_text.py`, testing
  `sanitize_rich_text()` directly as a pure function rather than through
  a service — covering every toolbar action's real HTML shape: bold,
  italic, color, the bold+color combined-tag case, bullet lists, nested
  lists, indent's blockquote-with-margin-only, and the existing XSS
  cases) plus the full 396-test backend suite passing, mypy clean
  across all 235 backend source files. Frontend
  `typecheck`/`lint`/`build` all clean. Verified live end-to-end via a
  real headless-Chromium Playwright session against a throwaway
  Enterprise account (created via the low-level `/tenants` primitive,
  deleted via `DELETE /identity/me` afterward): reproduced the exact
  reported bug shape first (color-then-bold-then-italic in one session,
  confirming all three previously wouldn't have survived together),
  confirmed all three now survive a real save/refetch round trip
  together in the same answer, confirmed a real bullet list renders
  with visible markers and survives the round trip, and confirmed
  indent produces a real `<blockquote>` with its margin intact — zero
  console errors throughout. No new backend dependency this round (pure
  code change to `app/core/rich_text.py`, already bind-mounted into the
  dev backend container — no Docker rebuild needed, unlike the earlier
  `bleach` addition itself).
- **Interview Preparation: topic image sizing** (2026-08-16, same day)
  — done, verified live in dev; prod not yet deployed. Reported
  directly by the user: a Topic's uploaded image rendered far too small
  to be useful. `InterviewTopicsSection.tsx`'s image display was a
  fixed `h-24 w-24 object-cover` square thumbnail (96×96px, always
  center-cropped to a square regardless of the source image's real
  shape) — replaced with a responsive `max-w-2xl max-h-[75vh]
  object-contain` image (capped by both width and height so a very
  large or very tall image still fits on screen, `object-contain`
  instead of `object-cover` so the full image is shown at its real
  aspect ratio rather than cropped) and the surrounding layout switched
  from a horizontal `flex` (small thumbnail + a column of buttons beside
  it) to a vertical stack (large image on top, the Add/Replace/Remove
  image buttons in a row underneath) — a wide layout stopped making
  sense once the image itself could span the card's full width.
  Frontend-only, no backend change (the private-bucket presigned-URL
  serving path is unchanged). Verified live via a real headless-Chromium
  Playwright session against a throwaway Enterprise account: uploaded a
  real 1200×800 JPEG and measured its actual rendered bounding box —
  672×448px (vs. the old fixed 96×96), respecting both the max-width
  and max-height caps, with the exact 1.5 source aspect ratio preserved
  (not cropped) — `typecheck`/`lint`/`build` all clean, zero console
  errors.
- **Interview Preparation: Topic sub-cards** (2026-08-16, same day) —
  done, verified live in dev; prod not yet deployed. Reported directly
  by the user: "We [have an] Edit button for main card for Topic, but
  we need to have the edit button for each sub-card... Similar to
  question and answer." `InterviewTopicsSection.tsx` was restructured
  to mirror `InterviewQuestionsSection.tsx`'s exact Answer/AI-Suggested-
  Answer sub-card pattern: a new bordered **Discussion sub-card** (its
  own header row + Edit button, swapping to a `RichTextEditor` +
  Save/Cancel only while actively editing, readonly `RichTextDisplay`
  or "No discussion yet — click Edit to add one." otherwise) and a
  bordered, now explicitly-labeled **Image sub-card** (same
  upload/replace/remove controls as before, just visually matching the
  new sub-card convention). The header-level pencil-icon Edit button on
  the Topic card itself is now scoped to **just Name/Section** — the
  Add/Edit dialog dropped its Discussion textarea entirely, matching
  how Questions' own Add dialog has never included the Answer field: a
  new Topic starts with no discussion, added afterward via the
  sub-card's own Edit action, not the creation form. Required
  extracting a new `TopicCard` subcomponent (previously the topic list
  was rendered inline in a `.map()`), holding its own local
  `isEditingDiscussion`/`discussionDraft` state — the same
  per-component-instance local-state shape `QuestionCard` already
  established, not new state architecture. No backend change needed —
  the sub-card's Save action reuses the existing
  `PATCH /interview-prep/topics/{id}` endpoint exactly as the header
  dialog's Save always did, just sending `discussion` alone alongside
  the topic's existing `name`/`section` rather than all three from one
  form. Frontend `typecheck`/`lint`/`build` all clean. Verified live via
  a real headless-Chromium Playwright session against a throwaway
  Enterprise account: confirmed the Add dialog no longer shows a
  Discussion field, confirmed a freshly-created topic's Discussion
  sub-card shows its own Edit button and correct empty-state text,
  edited and saved real discussion text through the sub-card and
  confirmed it displays readonly afterward with no stray Save/Cancel
  buttons, confirmed the Image sub-card now has its own "Image" label,
  and confirmed the header-level pencil-icon Edit dialog still opens
  correctly (pre-filled Name) and still has no Discussion field — zero
  console errors throughout.
- **Interview Preparation: alternating backgrounds, summary format,
  Table of Contents polish** (2026-08-16, same day) — done, verified
  live in dev; prod not yet deployed. Four rounds of direct feedback,
  landed together. **(1) Alternating card backgrounds**: the user's
  first request ("The background color pattern doesn't match with
  Interview Questions") was initially misread as "remove Topics'
  alternation to match Questions' plain look" — the user then clarified
  directly: **both** sections need distinguishable alternating
  backgrounds, not neither. Fixed properly: Questions gained the
  alternation it never had (Topics originally had it, Questions didn't
  — that mismatch was the real complaint), and the color pair for both
  changed from the original `bg-background`/`bg-card` to `bg-card`
  (pure white) / `bg-muted` (light gray) — the original pairing put
  half the rows at `bg-background` (`#F4F6F9`) sitting directly on a
  parent `<Card>` whose own background is already `bg-card` (`#FFFFFF`)
  *and* the other half at that same `bg-card` white, so alternating
  rows were only distinguishable in one direction, not a clean zebra
  stripe; white/`bg-muted` alternation is unambiguous in both
  directions, and both stay visually distinct from the sub-cards'
  existing fixed `bg-background` tone (Discussion/Answer/Image/
  AI-Suggested-Answer), which was intentionally left unchanged.
  **(2) Per-scope summary line reformatted**: from a wrapping row of
  separate chips to one line, pipe-separated —
  `"Master: 3 topics, 2 questions | Senior Agile Coach: 1 topic, 2
  questions"` — exact format requested, verified live against real
  seeded multi-scope data. **(3) Table of Contents section/"Questions"
  headers gained a trailing colon** (`"Business Agility:"`,
  `"Questions:"` — previously no colon). **(4) TOC entries are now real
  bulleted `<ul>`/`<li>` lists** (`list-disc pl-5`, restoring Tailwind
  Preflight's stripped default list styling — same
  `RICH_TEXT_CONTENT_CLASSES` gotcha the rich-text editor's own bullet
  lists already hit earlier the same day) instead of `flex flex-wrap`
  buttons with no visual list marker. Frontend-only, no backend change.
  Verified live via a real headless-Chromium Playwright session against
  a throwaway Enterprise account seeded with real multi-scope,
  multi-section data (a target role, 3 Master topics — 2 sharing a
  "Business Agility" section, 1 ungrouped — 2 Master questions, 1
  role-scoped topic + 2 role-scoped questions): confirmed the exact
  pipe-separated summary string, confirmed both colon-suffixed headers
  render, confirmed both TOC lists are genuine `<ul class="list-disc">`
  elements, and confirmed adjacent Topic *and* Question cards now both
  alternate between `bg-card`/`bg-muted` with no two adjacent cards
  sharing a background — zero console errors. `typecheck`/`lint`/
  `build` all clean.
- **Interview Preparation: mutual-exclusive accordions, AI answer
  hide/show, Topic Reference Links, confirm-before-delete on links**
  (2026-08-16, same day) — done, verified live in dev; prod not yet
  deployed. Four more rounds of direct feedback.
  **(1) Cross-section accordion mutual exclusivity**: opening a Topic
  now closes any open Question, and vice versa — previously
  `expandedTopicId`/`expandedQuestionId` were two fully independent
  pieces of state, so both a Topic and a Question could be open
  simultaneously. Replaced with one shared
  `expandedItem: { type: "topic" | "question"; id: string } | null` in
  `InterviewPrepPage.tsx`, with two small adapter functions
  (`setExpandedTopicId`/`setExpandedQuestionId`) presenting it back to
  each section as the exact `string | null` +
  `Dispatch<SetStateAction<string | null>>` shape
  `InterviewTopicsSection.tsx`/`InterviewQuestionsSection.tsx` already
  expected — neither section's own internal toggle logic needed to
  change at all, only the state's *source* moved. **(2) AI-Suggested
  Answer hidden by default**: the generated/failed/empty-state content
  block is now behind its own `CollapseToggle` (Show/Hide), starting
  collapsed — the model's text can be long and wasn't something the
  user necessarily wanted visible immediately, unlike their own Answer.
  Generating or regenerating auto-reveals it afterward (same "show the
  thing you just asked for" convention as auto-expanding a newly-added
  item elsewhere in this app) — verified live through a real Ollama
  generation, not just the toggle mechanics. **(3) Reference Links
  added to `InterviewTopic`** — previously Questions-only. Full stack:
  new `reference_links` JSON column on `interview_topics` (migration
  `b3f6a1c9d824`, same `list[{url, label}]` shape
  `interview_questions.reference_links` already uses — the
  `_links_to_domain`/`_links_to_json` mapping helpers in
  `app/adapters/db/repositories/interview_prep.py` were hoisted above
  both entities' mapping functions since they're now shared), entity/
  service/schema/router updated to match, and a new Reference Links
  sub-card in `InterviewTopicsSection.tsx`'s `TopicCard` — same inline
  add-link-without-a-dialog form and `<ul>` list Questions' own
  sub-card already uses, not a new UI pattern. `add()` deliberately
  does **not** take `reference_links` (a new Topic starts with none,
  added afterward via the sub-card) — same "content-heavy fields are
  added post-creation" precedent Discussion and Questions' own Answer
  field already established earlier the same day. **(4)
  Confirm-before-delete on reference-link removal, both sections** —
  reported directly by the user after testing: the "x" button on a
  reference link deleted it immediately with zero confirmation,
  breaking this app's own standing "every delete action confirms
  first" convention. Retrofitted onto Questions' existing list (its
  `removeLink` became `confirmRemoveLink`, gated behind a new
  `deleteLinkIndex: number | null` + `ConfirmDialog`, mirroring exactly
  how every other delete action in this app already works) and built
  the same way into Topics' brand-new list from the start, so neither
  section ever shipped the unconfirmed-delete behavior for real users.
  New backend test: `test_update_saves_reference_links` (plus the two
  pre-existing `TestUpdateAndDelete` tests updated for the new
  `reference_links` parameter). 397 backend unit tests passing, mypy
  clean across all 235 `app/` source files (note: running mypy against
  the full `tests/` tree surfaces a large pre-existing backlog of
  unrelated debt in test files this session never touched — this
  codebase's mypy convention has always been `mypy app` plus
  individually checking whichever specific test files were actually
  edited, not a bulk `tests/` sweep, consistent with every other
  `mypy` invocation logged in this file). Frontend
  `typecheck`/`lint`/`build` all clean. Verified live end-to-end via
  real headless-Chromium Playwright sessions against throwaway
  Enterprise accounts: confirmed a Topic and a Question can never both
  be open at once in either click direction, confirmed a real
  AI-generated answer stays hidden until Shown and auto-reveals on
  Generate, confirmed real reference links round-trip correctly through
  both the API directly and the new Topic sub-card's UI, and confirmed
  clicking "x" on a reference link (Topic or Question) shows a real
  confirm dialog naming the specific link — Cancel keeps it, confirming
  deletes only that one link and leaves the others untouched.
- **Dashboard: Interview Prep card now shows every scope, not just
  Master** (2026-08-16, same day) — done, verified live in dev; prod
  not yet deployed. Reported directly by the user: "Interview Prep card
  under Dashboard needs to be updated with stats from different
  roles." The card (`DashboardPage.tsx`'s `InterviewPrepCard`) had
  never been touched since its original build and only ever called
  `useInterviewTopics()`/`useInterviewQuestions()` with no scope
  argument (Master-only), with a `CardDescription` that literally read
  "Master profile" — every Target Role Profile's own prep content was
  invisible here despite being fully supported everywhere else in this
  feature. Fixed by switching the card to the same
  `useInterviewPrepSummary()` hook (`GET /interview-prep/summary`,
  already built earlier the same day) the Interview Prep page's own
  scope picker uses — one row per scope with real topic/question
  counts, rendered in the same label-left/badges-right row style
  `ProfileCompletenessCard`/`SkillIntelligenceCard` already established
  on this same page, rather than inventing a new visual pattern. No new
  backend work — purely a frontend switch from two Master-only,
  N+1-per-scope-if-extended queries to the one endpoint that already
  aggregates every scope in a single request. The old "N answered"
  badge was dropped (it required per-question answer-status detail the
  summary endpoint doesn't carry, and would have meant re-adding the
  N+1 query shape the fix was specifically avoiding) — topic/question
  counts per scope is the same granularity `useInterviewPrepSummary()`
  already exposes on the Interview Prep page itself. Verified live via
  a real headless-Chromium Playwright session against a throwaway
  Enterprise account seeded with a real target role and both
  Master-scoped and role-scoped topics/questions: confirmed the card
  now shows "Across 2 scopes," a Master row with correct topic/question
  counts, and a separate row for the real target role name with its own
  independent counts — zero console errors. `typecheck`/`lint`/`build`
  all clean.
- **Interview Preparation: committed and deployed to prod** (2026-08-16,
  end of day) — the entire Interview Preparation feature built across
  this session's many rounds above (Topics/Questions core, all UI
  enhancement rounds, the rich-text editor and its two live-caught bugs,
  Topic Reference Links, cross-section accordion mutual exclusivity,
  the Dashboard card fix) was committed in one commit
  (`54bdbb7`, "Add Interview Preparation feature") and pushed to
  `origin/main`, then deployed to prod via `start-prod.ps1`: both
  images rebuilt (the new `bleach` dependency baked in), migrations
  `a7c2f4e918bd` (interview preparation) and `b3f6a1c9d824` (topic
  reference links) applied cleanly against the real prod database
  (confirmed `alembic current` → `b3f6a1c9d824 (head)` afterward),
  `interview_answer_generation` prompt version seeded. Verified live
  against the real prod stack (not just health checks): a throwaway
  Enterprise account created via the low-level `/tenants` primitive
  confirmed a real topic create → PATCH round trip through the actual
  running prod backend, including the XSS-sanitization path (`<script>`
  stripped, `<b>` preserved) — then deleted via `DELETE /identity/me`,
  same cleanup discipline used throughout dev verification all day.
- **Interview Preparation: Question categories** (2026-08-17) — done,
  verified live in dev; prod not yet deployed. First of two enhancement
  requests from the same message ("The interview questions can [be]
  categorized... give the user the ability to add the questions to a
  specific category, if already exists, or add the category when
  adding the question"). Directly mirrors `InterviewTopic.section`'s
  existing shape: a new `category: str | None` column on
  `interview_questions` (migration `c5e91b4f7a03`), full stack (entity/
  model/repository/service/schema/router), a datalist-of-existing-
  values `<Input>` in the Add/Edit dialog (same UX as Topics' Section
  field), and a new `lib/group-interview-questions-by-category.ts`
  (line-for-line mirror of `group-interview-topics-by-section.ts`,
  reimplemented rather than generalized since the two source types
  differ) grouping questions by category in both the main question
  list (category header, uncategorized questions in a trailing bucket
  with no header) and the Table of Contents (nested one level under the
  existing "Questions:" label, e.g. "Questions:" → "Behavioral:" →
  the actual question links). **A real correctness risk caught before
  shipping, not after**: `category` is optional in
  `InterviewQuestionUpdateRequest` (Pydantic default `None`) but always
  unconditionally applied by the service/router — meaning any partial
  update that didn't explicitly resend the existing category would
  silently wipe it. Threaded `category: question.category` through
  every one of `InterviewQuestionsSection.tsx`'s partial-update call
  sites (Save Answer, Add Link, Remove Link), the same "resend
  unchanged fields too" convention this app already established for
  `manual_answer`/`reference_links` in this exact file. 2 new backend
  unit tests (`test_adds_a_question_with_a_category`,
  `test_category_defaults_to_none`), full 399-test backend suite
  passing, mypy clean across all 235 `app/` source files. Frontend
  `typecheck`/`lint`/`build` all clean. Verified live via a real
  headless-Chromium Playwright session against a throwaway Enterprise
  account: added two questions under the same "Behavioral" category via
  datalist reuse and confirmed a single shared header (not duplicated),
  confirmed the Table of Contents shows the nested category sub-header,
  and confirmed editing a previously-uncategorized question into an
  existing category correctly re-groups it under that same single
  header — zero console errors.
- **Interview Preparation: multi-role/Master scope tagging** (2026-08-17,
  same day) — done, verified live in dev; prod not yet deployed. The
  second of the two enhancement requests from the same message: "Each
  question or topic can be tagged with one or more roles... When tagged
  to a role apart from the current role, the particular item will be
  available in that role as well. Correcting in one place will update
  in others automatically." Genuinely new territory for this domain —
  Topics and Questions went from a single scalar `target_role_id`
  (`None` = Master) to a real many-to-many tagging model. Four design
  questions were asked and answered directly rather than assumed:
  **Master is a selectable tag alongside real Target Roles** (not
  role-only); the multi-select is a **fully flat, freely editable set**
  — no distinguished "home" scope, the scope an item was created under
  can be unchecked same as any other; delete asks **"remove from just
  this scope, or delete everywhere it's tagged"** (the user's own
  words, driving a real 3-way delete UX rather than a plain yes/no);
  and reordering is **independent per scope** — moving an item in one
  scope's list never touches its position in another scope's list.
  **Backend — full replacement, not an additive column**: `target_role_id`
  and `display_order` were removed from `interview_topics`/
  `interview_questions` entirely, replaced by two new join tables,
  `interview_topic_scope_tags`/`interview_question_scope_tags`
  (migration `d4a8f21e6c37`) — `(item_id, target_role_id nullable)` per
  tag row, each carrying its **own** `display_order` (the mechanism
  behind independent per-scope ordering). Two partial unique indexes
  per table (`WHERE target_role_id IS NOT NULL` / `WHERE target_role_id
  IS NULL`) enforce "at most one tag per item per scope" — a plain
  `UNIQUE(item_id, target_role_id)` constraint would silently allow
  duplicate Master tags, since Postgres treats every `NULL` as distinct.
  **A real design bug caught before running any tests, not by review**:
  the tag tables initially had no `user_id` column — without one,
  computing "next display_order for this user's Master-scoped items"
  has no `TargetRole` row to join against for user-filtering (Master
  has `target_role_id IS NULL`), which would have silently pooled every
  user's Master-tagged items into one shared, cross-user ordering
  sequence. Fixed pre-emptively (caught via reasoning about the
  `next_display_order` query shape, not a failing test) by adding a
  denormalized `user_id` to both tag tables before ever running
  `alembic upgrade head` against real data. `InterviewTopic`/
  `InterviewQuestion` entities now carry `scope_target_role_ids:
  list[UUID | None]` instead of a single `target_role_id`; both
  services gained `_dedupe_scopes()` (order-preserving,
  `list(dict.fromkeys(...))`) and reject an empty scope list with
  `ValidationError(code="SCOPE_REQUIRED")` — an item tagged to nothing
  would be unreachable from any page. `delete()` on both services now
  takes `target_role_id` (the scope currently being viewed) and
  `delete_everywhere: bool`: a full soft-delete fires when
  `delete_everywhere` is true OR the item only has one scope tag left
  (removing its only tag and deleting it are the same outcome), else a
  new `remove_scope()` repository method deletes just that one tag row,
  leaving the item fully intact under its other tags. `move()` is a
  bespoke swap directly against the tag table (not reusing
  `reorder.py`'s `move_item`, since tag rows have no `deleted_at`) —
  queries same-scope, same-user tag rows joined to the not-deleted item
  table, swaps `display_order` with the correct neighbor.
  `InterviewAnswerService` (AI generation) now grounds on the first
  real (non-Master) tagged role, falling back to Master profile context
  if the item is Master-only — deliberately not blending every tagged
  role's context into one generation call. Both new tag tables get
  `ON DELETE CASCADE` on the item FK and the target-role FK — deleting
  a Topic/Question or a TargetRole just removes that one tag row, which
  also means `account_deletion.py` needed **no new cleanup code** for
  the tag tables at all (only a stale comment naming the old
  `ON DELETE SET NULL` behavior was fixed) — confirmed, not assumed.
  55 backend unit tests across the 4 interview-prep test files rewritten
  for the new multi-scope fake-repository shape (`FakeInterviewTopicRepository`/
  `FakeInterviewQuestionRepository` now simulate the join table as
  `dict[item_id, dict[scope, display_order]]`), full 417-test backend
  suite passing, mypy clean across all 235 source files. **Verified live
  via direct HTTP calls before any frontend work began** (throwaway
  Enterprise account, deleted afterward): a topic tagged `[null,
  role_id]` appeared identically (same `id`) under both `GET
  .../topics` (Master) and `?target_role_id=<role_id>`; a `PATCH` made
  while viewing the role scope was immediately visible from the Master
  GET too (same underlying row); `DELETE ...?delete_everywhere=false`
  from Master removed it from the Master list while it stayed visible
  under the role; a follow-up `DELETE
  ...?target_role_id=<role_id>&delete_everywhere=true` removed it from
  there too; moving an item "up" with `target_role_id=<role_id>` in the
  move request body reordered the role-scoped list while the
  Master-scoped list's order stayed untouched — independent per-scope
  ordering confirmed at the API level, not just reasoned about.
  **Frontend**: two new shared components — `ScopeTagSelector.tsx`
  (plain checkbox multi-select, no heavy UI kit, matching this app's
  hand-rolled-primitives convention) and `DeleteScopeChoiceDialog.tsx`
  (Cancel / "Remove from {scope} only" / "Delete everywhere", shown
  only when the item being deleted has more than one scope tag — a
  single-scope item still uses the plain `ConfirmDialog` as before,
  since "remove its only scope" and "delete everywhere" are the same
  outcome there). Both `InterviewTopicsSection.tsx`/
  `InterviewQuestionsSection.tsx` gained a `targetRoles` prop (threaded
  from `InterviewPrepPage.tsx`'s already-fetched `useTargetRoles()`,
  no new fetch), a `scopeLabelFor()` helper for the delete dialog's
  "Remove from X only" label, and every one of their internal
  `update()` call sites — the Add/Edit dialog's own submit, plus each
  card's Discussion/Answer-save, Add-link, and Remove-link
  mini-mutations — now resend `scope_target_role_ids` alongside every
  other already-established "resend unchanged fields too" field
  (`reference_links`, `manual_answer`, `category`/`section`), same
  convention this file already documents for this exact pair of
  components. Query hooks
  (`frontend/src/api/queries/interview-prep.ts`) changed shape too:
  `useDeleteInterviewTopic`/`useDeleteInterviewQuestion`'s mutation
  functions now take `{id, deleteEverywhere}` instead of a bare id, and
  send `target_role_id`/`delete_everywhere` as query params. Verified
  live via two separate real headless-Chromium Playwright sessions
  (one for Topics, one for Questions — throwaway Enterprise accounts,
  each deleted via `DELETE /identity/me` afterward), 19 checks total,
  all passing, zero console errors either run: tagging a new item to
  both Master and a real Target Role via the checkbox UI and confirming
  the exact same row (not a copy) appears under both scopes; editing
  while viewing the non-Master scope and confirming the edit is visible
  from Master immediately after switching (same underlying row, no
  refetch-lag); the delete-scope-choice dialog appearing only for a
  multi-tagged item, "remove from this scope only" leaving the item
  intact under its other tag, and a follow-up "delete everywhere"
  actually removing it from every scope; a single-scope item correctly
  using the plain `ConfirmDialog` instead (Questions run, explicit
  check); and, Topics-only, adding a second multi-tagged item and
  moving it up while viewing the Target Role scope, confirming the
  Target-Role-scoped list's order changed while the Master-scoped
  list's order was completely unaffected — independent per-scope
  reordering confirmed through the real UI, not just the API.
- **RichTextEditor: rainbow gradient text-color swatch** (2026-08-17,
  same day) — done, verified live in dev; prod not yet deployed. User
  asked for two things together: rolling the rich-text editor out to
  every "edit" field in the app, and adding a rainbow option to its
  color palette. On investigation, the first was scoped back after
  presenting the real tradeoff to the user: the other 7 multi-line
  description fields (Experience, Education, Career Goals, Career
  Highlights, Key Achievements, Peer Endorsements, Executive Summary)
  all use a plain-text "• " bullet convention that the resume-extraction
  AI prompt, `DescriptionText`'s renderer, and both Word/PDF resume
  export builders all depend on — converting them to HTML would mean
  reworking all three of those consumers, not just swapping the input
  control. User chose to leave that rollout for a separate future pass
  and scope this round to the color palette only.
  **The rainbow swatch itself required a different mechanism than the
  other swatches**, not just another entry in the color array:
  `document.execCommand('foreColor', ...)` only ever accepts a single
  solid CSS color — there's no way to hand it a gradient. Implemented
  as a genuinely different code path in
  `frontend/src/components/ui/rich-text-editor.tsx`'s new
  `applyRainbow()`: reads the live `window.getSelection()`/`Range`
  directly (bypassing `execCommand` entirely) and wraps it in a plain
  `<span data-rainbow="true">` marker — `Range.surroundContents()` first
  (the common case), falling back to `extractContents()` + re-`insertNode()`
  when the selection's boundaries partially cross an existing element
  (`surroundContents` throws in that case; the fallback handles any
  selection shape). The actual gradient lives entirely in a new
  `[data-rainbow="true"]` rule in `globals.css` (`background:
  linear-gradient(...)` + `background-clip: text` + `color: transparent`,
  the standard CSS gradient-text technique) — same literal gradient
  string as `.rainbow-border`/`RAINBOW_GRADIENT_BG` elsewhere in this
  app, duplicated again since CSS can't import a JS/TS constant.
  **Deliberate security choice, decided with the user up front**: rather
  than allow the client to send arbitrary gradient/background CSS
  through the rich-text sanitizer (which would mean trusting
  client-supplied `url()` values), `app/core/rich_text.py`'s allowlist
  only grew by one fixed attribute — `data-rainbow` on `span` — with the
  gradient itself defined once in the stylesheet, never in anything a
  request body carries. 2 new backend unit tests
  (`test_rainbow_marker_span_survives`,
  `test_rainbow_attribute_only_allowed_on_span_not_other_tags`), full
  419-test backend suite passing, mypy clean across all 235 `app/`
  source files. Frontend `typecheck`/`lint`/`build` all clean. Verified
  live via a real headless-Chromium Playwright session against a
  throwaway Enterprise account: confirmed the swatch button renders in
  the toolbar, selecting text and clicking it wraps the selection in a
  real `<span data-rainbow="true">` (not just asserted — the DOM was
  inspected directly), confirmed via `getComputedStyle` that the
  rendered color is genuinely transparent and `background-clip` is
  genuinely `text` (not just that the attribute exists), and confirmed
  the marker survives a real save → sanitize → re-fetch → readonly-render
  round trip through the actual API — zero console errors throughout.
- **Rich-text editor rollout: Career Profile + Learning Log**
  (2026-08-17, same day) — done, verified live in dev; prod not yet
  deployed. User asked for `RichTextEditor` (previously Interview Prep
  -only) on every user-editable multi-line field: Career Profile's
  Headline, Executive Summary, Experience/Education/Career Highlights/
  Key Achievements descriptions, Peer Endorsements' testimonial
  (`content`), and Learning Intelligence's Learning Log `notes` (which
  was a single-line `<Input>`, not even a `<Textarea>`, before this —
  upgraded to a genuine multi-line rich control, not just a swap).
  Entered plan mode for this one (unlike the palette-only round above)
  because a full codebase survey surfaced two real, non-obvious
  dependencies a simple Textarea→RichTextEditor swap would have broken
  silently: existing data is plain text (some of it using the
  hand-rolled "a line starting with `• ` is a bullet" convention
  `ExperienceSection.tsx`'s `DescriptionText` and the resume-extraction
  AI prompt both already established), and the Word/PDF resume export
  builders read these exact fields as plain text with that same
  convention — switching storage to HTML without addressing either
  would have silently collapsed every multi-line description into one
  run-on paragraph (bare `\n` is ignorable whitespace in HTML) and left
  the exporters bullet-blind. Three explicit decisions confirmed with
  the user before writing code: Headline is included despite being a
  short line (not left plain); existing plain-text data gets a
  one-time migration to equivalent HTML (not a permanent dual-format
  detection path living in the display component and both export
  builders forever); Resume Intelligence's AI-merged descriptions stay
  plain text, unchanged (a merged item looks unformatted until the user
  reformats it by hand — accepted tradeoff, not silently "fixed" by
  auto-converting AI output the user never reviewed as final).

  **Backend — sanitize on write**: `sanitize_rich_text()` (already
  built for Interview Prep) added to `add()`/`update()` on
  `experience_service.py`, `education_service.py`,
  `career_goal_service.py`, `career_highlight_service.py`,
  `key_achievement_service.py`, `peer_endorsement_service.py` (`content`
  is a required, non-`Optional` `str` here — unlike every other field —
  so `sanitize_rich_text(content) or ""` coerces the `str | None`
  return back to the field's actual type), and
  `career_profile_service.py`'s `update()` for both `headline` and
  `summary` (previously unconditional overwrites with no `is not None`
  guard, per that method's existing shape — unchanged, sanitize just
  wraps the assignment).

  **Backend — plain-text → HTML converter**: new
  `plain_text_to_rich_html()` in `app/core/rich_text.py` reimplements
  `DescriptionText`'s exact grouping logic in Python (split on `\n`,
  drop blank lines, detect the `• ` prefix, group consecutive same-type
  lines into blocks, emit `<ul><li>` for bullet blocks / `<p>` per line
  otherwise, HTML-escape then run through `sanitize_rich_text()`) — a
  no-op (returns the value unchanged) on anything that already contains
  a `<`, which is what makes the migration script below safe to re-run.

  **Backend — one-time migration**: new
  `backend/scripts/migrate_plain_text_descriptions_to_html.py`, run
  once per environment, converting every existing plain-text value
  across `career_profiles.headline`/`.summary`, `experiences.description`,
  `educations.description`, `career_goals.description`,
  `career_highlights.description`, `key_achievements.description`,
  `peer_endorsements.content`, and `learning_items.notes`.
  **A real, unanticipated privilege error caught live, not guessed**:
  the script's first version used the shared `async_session_factory`
  (`app/adapters/db/base.py`, pinned to the restricted `compass_app`
  runtime role) and failed outright —
  `psycopg.errors.InsufficientPrivilege: must be owner of table
  career_profiles` — the moment it tried
  `ALTER TABLE ... DISABLE ROW LEVEL SECURITY`; only the table owner can
  run that statement, and (unlike what this file's own earlier RLS
  notes might imply) the app's runtime role is deliberately *not* the
  owner, specifically so `FORCE ROW LEVEL SECURITY` has teeth against
  it. Fixed by building a dedicated engine/session from
  `migrations_database_url` (the `compass` superuser/owner role
  Alembic itself already uses, per `alembic/env.py`) instead — same
  fallback-to-`database_url`-if-unset behavior, and the module still
  imports `app.adapters.db.base` once for its Windows-event-loop-policy
  side effect even though it doesn't use that module's engine.
  **A second real discovery from actually running it, not assumed**: an
  earlier same-session check of these tables via a plain unscoped
  `psql -U compass_app` connection had shown 0 rows everywhere,
  which read as "dev DB is empty" — actually just RLS silently hiding
  every real row from a session with no `app.tenant_id` context set
  (`current_setting(..., true)` returns NULL, and `tenant_id = NULL` is
  never true in SQL's three-valued logic). The real migration —
  running with RLS explicitly disabled for its own duration — found
  179 experiences, 53 key achievements, 34 educations, and more: this
  session's own accumulated real historical data, not empty at all.
  Verified idempotent live: a second run immediately after reported
  `rows_updated=0` for every field. Spot-checked via direct SQL as the
  owner role afterward: real bullet lines correctly became `<ul><li>`,
  a line with irregular whitespace after the `•` character (`"•    Advising..."`,
  multiple spaces/tabs instead of the exact `"• "` the detection checks
  for) fell through to a plain `<p>` instead of a bullet — confirmed
  this exactly matches the *pre-existing* frontend/export behavior for
  that same malformed convention, not a new regression introduced by
  the migration.

  **Backend — resume export, a real HTML→document renderer, not a
  bullet-prefix check**: new
  `app/adapters/documents/rich_text_export.py` — a small hand-rolled
  walker on Python's stdlib `html.parser.HTMLParser` (no new dependency;
  the sanitizer's own allowlist is narrow enough that a full HTML/XML
  library wasn't needed) turning sanitized rich-text HTML into a flat
  list of `RichBlock` (bullet/indent flags + a list of `RichRun`:
  text/bold/italic/underline/color). `<br>` is handled without ever
  pushing a stack entry for it, specifically because it has no matching
  end tag to pop — an earlier draft that pushed/popped indiscriminately
  for every tag would have desynced the color stack the first time a
  `<br>` appeared. A `data-rainbow="true"` span is walked like any other
  span but deliberately produces `color=None` — gradient text has no
  Word/PDF equivalent, so it renders as plain default-color text in
  both exported formats rather than erroring or approximating a solid
  color. `resume_docx_builder.py`'s old `description_lines()`
  /`strip_bullet_marker()` plain-text logic (`resume_data.py`) is
  replaced by a new `_add_rich_blocks()` (bullet blocks → `"List
  Bullet"` paragraph style, runs → real per-run `.bold`/`.italic`/
  `.underline`/`RGBColor` on each `document.add_run()`) used everywhere
  a description/summary/content field is rendered — Experience,
  Education (dedup `exclude` still works, now comparing a block's
  flattened text against the reference string), Key Achievements
  (title stays its own bullet line, description now renders as its own
  block(s) below it rather than appended inline after a colon — a
  necessary layout change once descriptions can be multi-line/
  multi-block), Career Goals, Recommendations (`default_style="Intense
  Quote"` for non-bullet blocks), and the header's Summary section.
  `resume_pdf_builder.py` gets the equivalent `_rich_blocks_flowables()`
  — reportlab's `Paragraph` mini-markup already natively understands
  `<b>`/`<i>`/`<u>`/`<font color="...">`, so `_block_markup()` is a
  near-direct translation rather than a from-scratch renderer;
  consecutive bullet blocks are grouped into one `ListFlowable` the
  same way the docx builder groups them into one "List Bullet" run of
  paragraphs. Recommendations' curly-quote wrapping
  (`_quoted_rich_markup()`) joins a testimonial's blocks with reportlab's
  own `<br/>` inside one `Paragraph` rather than reusing the bullet
  -grouping machinery, since a testimonial is realistically always
  prose, never a list. **A real, pre-existing behavioral inconsistency
  between the two builders — that the PDF builder bulleted every
  description line including non-`• `-prefixed ones, while the docx
  builder and the frontend both correctly distinguished bullet vs.
  plain lines — is fixed as a natural side effect** of both builders
  now driving off real semantic HTML (`<li>` vs. plain block) instead
  of each independently re-implementing a per-line text heuristic.
  Both builders' `headline` usage in the name/role subtitle line goes
  through a new `plain_text()` helper (flattens to unformatted text,
  concatenating runs within a block with no added spaces, joining
  blocks with one space) rather than trying to preserve inline
  formatting inside a joined `"{role_label} — {headline}"` string — a
  deliberate, low-stakes simplification, not an oversight.
  `resume_data.py`'s now-dead `description_lines()`/`strip_bullet_marker()`
  were deleted entirely (confirmed zero remaining callers anywhere,
  including tests, before removing) rather than left as unused code.
  **A real, necessary test-fixture update, not a regression**: 2 of 14
  existing `test_resume_document_builders.py` tests fed raw plain text
  with literal `"• "` markers straight into `ResumeData` fixtures,
  which no longer represents valid stored data under this new
  architecture — updated to pass the equivalent `<ul><li>` HTML instead
  (matching what the migration script / a real rich-text edit would
  now actually produce), confirmed passing again. 47 new backend unit
  tests total (`test_rich_text.py`'s new `TestPlainTextToRichHtml`
  class, and a new `test_rich_text_export.py` covering
  `parse_rich_text()`/`plain_text()` — bare untagged text, `<div>`-per
  -line, nested list bullets, blockquote indent, bold/italic/underline/
  color extraction and normalization from Chromium's real `rgb(...)`
  output, the rainbow-carries-no-color case, `<br>`'s no-matching-end
  -tag handling, empty-block dropping) — full 450-test backend suite
  passing, mypy clean across all 236 `app/` source files.

  **Frontend**: every field listed above had its `<Textarea>` (or, for
  Headline and Learning Log notes, its `<Input>`) replaced by
  `RichTextEditor`, and its readonly render replaced by
  `RichTextDisplay` — inside whichever edit-affordance shape that field
  already had (most are inside an existing Add/Edit `<Dialog>` form;
  Executive Summary and Headline are inline edit-in-place). `RichTextDisplay`
  gained a `whitespace-pre-line` class as a defensive addition — inert
  for real HTML (already broken into block-level elements) but keeps
  Resume Intelligence's deliberately-still-plain-text merged
  descriptions from collapsing into one run-on line, per the "leave
  merge as plain text" decision above. `ExperienceSection.tsx`'s
  `DescriptionText` component (the bullet-grouping logic now duplicated
  server-side as `plain_text_to_rich_html()`) is deleted entirely.
  `EducationSection.tsx` gained a readonly `RichTextDisplay` block it
  never had before — its description field was write-only from the UI
  before this (created via the Add dialog, never once rendered
  anywhere), confirmed by reading the actual pre-existing component
  code, not assumed. Verified live via a real headless-Chromium
  Playwright session against a throwaway Enterprise account: edited
  Headline with bold and confirmed a real `<b>` renders; edited
  Executive Summary with the color swatch and confirmed a real
  `<span style="color:...">` renders; added an Experience with a real
  bullet list (confirmed an actual `<li>` element, not just styled
  text); added a Career Goal with italic (representative of the 4
  sections sharing the identical simple pattern — Career Highlights/Key
  Achievements/Peer Endorsements weren't each re-tested individually
  given the code is structurally identical); added a Learning Log item
  and confirmed its notes field — upgraded from a single-line `<Input>`
  — now accepts and saves real multi-line rich content — zero console
  errors throughout.

  **Migration run live against the real dev database**: confirmed via
  direct SQL as the `compass` owner role that real historical
  descriptions now contain genuine `<ul><li>`/`<p>` HTML (not just
  reasoned about), and idempotency confirmed via a real second run.

  **Real resume download verification** (both formats, not just the
  app UI): generated a profile with bold/italic/colored/bulleted/
  rainbow content, downloaded the actual `.docx` and `.pdf` files, and
  inspected them directly — `python-docx` confirmed exact run-level
  `bold`/`italic`/`font.color.rgb` (`DC2626`) on the right substrings
  and `"List Bullet"` paragraph style on the bullet items, with the
  rainbow run correctly carrying no color; `pdfplumber` confirmed the
  extracted text matches, the same substring's characters carry
  `non_stroking_color = (0.862745, 0.14902, 0.14902)` (exactly `#dc2626`
  normalized to 0–1), the rainbow substring carries no color entry at
  all, and `Helvetica-Bold`/`Helvetica-Oblique` font variants are
  present exactly where bold/italic text was expected — confirming the
  shared `rich_text_export.py` walker renders correctly through both
  independent document-generation pipelines, not just one.
- **Tech debt + security hardening pass** (2026-08-17) — done, deployed
  to both dev and prod. Two audit-then-fix rounds, both delegated to a
  background investigation first so the fix list was evidence-based
  rather than guessed.
  **Tech debt**: no loose `TODO`/`FIXME` markers exist anywhere in this
  codebase (confirmed, not assumed). Fixed the two real things found:
  (1) `_unique_test_phone_number()` in `test_identity_flow.py` only drew
  from 100 possible values (one fixed area code) — confirmed live that
  this was a real, currently-firing flaky-test source (2 failures in a
  552-test run), not just a theoretical risk; widened to 2,000
  combinations (20 real, libphonenumber-valid area codes × the reserved
  555-01XX block). (2) ~29 `# type: ignore[arg-type]` suppressions
  across CIKG repositories and every reorder endpoint, all one root
  cause (SQLAlchemy `Column[str]` assigned into a domain `Literal[...]`
  with no runtime narrowing) — eliminated by typing the underlying
  Pydantic request fields as real `Literal`s (`direction`, alias
  `source`, revision `source_attribution`) instead of pattern-validated
  `str`, and by naming the remaining DB-CHECK-constrained trust once
  per file via a small `cast()` helper instead of repeating the ignore
  at every mapping call site — mirrors the existing centralization
  precedent in `app/adapters/db/reorder.py`. Two ignores were
  deliberately left alone (`resume_intelligence` router's JSON-column
  mapping, `content_revision_service`'s untyped revision-payload
  casts) — genuinely untyped external data, not a DB-constrained
  column, different root cause.
  **Security**: full-codebase audit (hardcoded secrets, plaintext
  password handling, SQL injection/XSS, authz gaps on the newest
  domains, CORS/deploy config, dependency CVEs) came back clean on
  everything except two real, fixable items. (1) `Settings.jwt_secret_key`'s
  dev-convenience placeholder default (`"change-me-in-every-environment"`,
  plaintext in this public repo) had no guard against reaching
  production — confirmed prod's real `.env` already has a proper
  secret (not currently exploited), but a future misconfigured deploy
  could have silently signed real tokens with a value anyone can read.
  Closed with a Pydantic `model_validator` that hard-fails at
  `Settings` construction time if `app_env=production` and the secret
  is still the placeholder; dev/local (which intentionally relies on
  the known placeholder for local JWT minting, e.g. the account-
  recovery investigation technique documented elsewhere in this file)
  is unaffected. (2) Known-CVE dependencies: `npm audit fix` patched
  `nanoid` (HIGH, infinite loop) and `brace-expansion`/`js-yaml`
  (HIGH); backend `cryptography`/`h2` upgraded to clear their CVEs
  (local-venv-only — the Docker image already builds fresh from
  unpinned `pyproject.toml`). `react-router`'s open-redirect CVE and
  `esbuild`/`vite`'s dev-server CVE were deliberately left unfixed —
  both only have fixes via a major version bump (6→7, 5→8), real
  breaking-change risk to core routing/build tooling that deserves its
  own separately-tested upgrade, not one folded into an audit pass.
- **Groq model 404 fix** (2026-08-17) — done, deployed. User-reported
  error generating an Interview Prep AI-Suggested Answer: `Groq request
  failed: 404 Not Found`. Root cause confirmed live via a direct
  `GET /openai/v1/models` call with the real API key: Groq silently
  removed `llama-3.3-70b-versatile` and `llama-3.1-8b-instant` from
  their catalog entirely, no deprecation notice. `llama-3.3-70b-versatile`
  was also prod's actual `AI_DEFAULT_MODEL` (Anthropic's API key is
  unset there, so the whole platform runs on Groq's free tier by
  design), which is why this hit broadly rather than only affecting
  users who'd manually picked one of the two dead models. Replaced both
  with `openai/gpt-oss-120b`/`20b` (confirmed live working) in the
  model catalog, display-name map, and prod's `AI_DEFAULT_MODEL` env
  value; since seeding is additive-only, also ran a direct, in-place
  `model_name` UPDATE against both the dev and prod `model_versions`
  tables (preserves each row's `id`, so `ai_invocations` history and
  any user's `preferred_model_version_id` stay intact). Verified
  end-to-end against the real Groq API through the app's actual code
  path, not just the raw API.
- **Interview Preparation: follow-up questions** (2026-08-17) — done,
  deployed. Requested directly by the user: the ability to attach one
  or more follow-up questions to any Interview Question. Two design
  questions were asked and answered up front: follow-ups get full
  Manual Answer + AI-Suggested Answer support (not just plain text),
  and nesting is single-level only (a follow-up can't itself have
  follow-ups).
  A follow-up is the SAME `InterviewQuestion` entity, not a new one —
  a nullable, self-referential `parent_question_id` (migration
  `f4b8c92e6a17`, `ON DELETE CASCADE`, since a follow-up has no
  independent meaning once its parent is gone) gets a manual answer,
  AI-generated answer, and reference links for free. Deliberately NOT
  scope-tagged like a top-level question — no
  `InterviewQuestionScopeTagModel` rows, no `ScopeTagSelector` in its
  UI — it's visible wherever its parent is, inheriting the parent's
  scopes entirely. Its ordering among siblings is a plain
  `display_order` column on the row itself (re-added after an earlier
  migration had dropped it), reordered via
  `app/adapters/db/reorder.py`'s centralized `move_item`/
  `next_display_order` helper rather than the scope-tag-table-based
  swap logic top-level questions use.
  `InterviewQuestionRepository.list_for_scope()`/`update()`
  batch-attach each top-level question's follow-ups (one extra query,
  not N+1) into a new transient `follow_ups` field, so the API embeds
  them nested — `InterviewQuestionResponse` is genuinely
  self-referential (Pydantic v2 `model_rebuild()`), one level deep.
  `InterviewAnswerService.generate_answer()` grounds a follow-up's AI
  answer in its PARENT's role/topic context (a follow-up's own
  `scope_target_role_ids`/`topic_id` are always empty) rather than
  silently regressing to generic Master-profile grounding, and the
  prompt template gained a `parent_question_context` variable so the
  model answers in the actual conversational context
  (`interview_answer_generation` prompt bumped to v2). New endpoints:
  `POST .../questions/{id}/follow-ups`, `PATCH`/`DELETE`/`POST-move
  .../follow-up-questions/{id}`. Frontend: a new "Follow-up Questions"
  sub-card per question and a `FollowUpQuestionCard` component — a
  leaner sibling of `QuestionCard` reusing the same Answer/AI-Answer/
  Reference-Links shape without category/topic/scope concerns.
  28 new backend unit tests, 566 total passing, mypy clean.
  **Same-day follow-on polish, all from direct live feedback**: (1)
  the Follow-up Questions sub-card moved above Reference Links
  (was below); (2) a follow-up's question text now renders bold,
  matching the parent's weight (was accidentally left normal); (3)
  follow-up cards now accordion against each other app-wide — opening
  one closes whichever other follow-up was open, previously only
  scoped within one parent's own list, lifted to a new
  `expandedFollowUpId` in `InterviewPrepPage.tsx` (kept separate from
  the existing Topic/Question `expandedItem` state, since a follow-up
  only ever renders while its own parent is already open, so there's
  no "does opening this close a Topic" case to reconcile); (4)
  follow-ups now appear in the Table of Contents, nested one indent
  level under their parent (a second `list-disc <ul>` inside the
  parent's `<li>`) — selecting one from the TOC force-opens both the
  parent and the follow-up together, since a follow-up can't render
  otherwise; (5) an empty Topic/Question/follow-up (no discussion, no
  manual or AI answer) now renders in red (`text-destructive`) in the
  TOC instead of the normal accent color — mirrors the exact same
  emptiness checks the page's own "No discussion yet"/"No answer yet"
  states already use. All verified live via real headless-Chromium
  Playwright sessions against throwaway Enterprise accounts.
- **Interview Prep Answer box height + RichTextEditor fixes**
  (2026-08-17) — done, deployed. User asked for the Answer box taller;
  took three rounds to land correctly, each round's miss instructive:
  round 1 (+30%, 192px→250px) and round 2 (→400px) only raised the
  READONLY display's `max-height` — invisible for short content, since
  a box only grows past its natural size once content actually
  overflows the cap, and neither round touched the box actually typed
  into at all. Round 3 tried fixing the edit box specifically via a
  `className="min-h-[400px]"` prop — but `RichTextEditor` had a real,
  latent bug: `className` landed on the *outer* wrapper (toolbar +
  editable area together), never on the actual `contentEditable`
  element being measured (confirmed live: edit box height stayed
  100px regardless). Fixed by moving `className` onto the
  `contentEditable` div's own `cn()` call (last, so `tailwind-merge`
  lets it override the default `min-h-[100px]`) — safe since no other
  caller anywhere in the app (confirmed via full grep — Career
  Profile's several `RichTextEditor` usages) passes `className` at
  all. **Then corrected per explicit user feedback** ("I didn't want
  400px box regardless of content length... only when content goes
  beyond certain length... for both view and edit mode"): removed the
  `min-h-[400px]` floor everywhere it had just been added, keeping
  only `max-h-[400px] overflow-y-auto` — natural sizing up to the cap,
  scrolling past it, in both modes. Final verified state: empty edit
  box ~100px, short saved answer ~20px, long content in both modes
  caps at ~400px and is genuinely scrollable (`scrollHeight` >
  `clientHeight`).
  **Separately, two RichTextEditor fixes from a follow-up bug report +
  feature request** (still 2026-08-17): (1) "bold sometimes applies,
  sometimes doesn't" — root-caused live, not guessed:
  `execCommand('bold')`'s toggle is fully deterministic
  (`queryCommandState('bold')` at the current selection decides on/off),
  but a selection spanning a MIX of already-bold and not-bold text
  toggles the *entire* selection to whichever state it wasn't already
  fully in — confirmed via a real reproduction (bold "gamma" alone,
  select "beta gamma delta", click Bold → whole range goes bold; click
  Bold again on that now-fully-bold range → whole range un-bolds).
  Correct execCommand behavior, but the Bold/Italic buttons had zero
  visual indicator of the *current* selection's state, so the outcome
  read as arbitrary. Fixed by tracking real active-format state (a
  `selectionchange` listener, scoped per editor instance via
  `editorRef.current.contains(selection.anchorNode)` since a page can
  have several `RichTextEditor`s mounted at once, calling
  `queryCommandState` for bold/italic/underline) and highlighting the
  matching toolbar button — toggling is now predictable because it's
  visible, not because the underlying semantics changed. (2) Added
  Underline (`execCommand('underline')`, same `styleWithCSS=false`
  treatment as bold/italic) — the backend sanitizer
  (`app/core/rich_text.py`) already allowed the `<u>` tag from this
  component's original design, so only the missing toolbar button
  needed adding, no backend change. Verified live: underlining
  produces a genuine `<u>` tag that survives a real save→sanitize→
  re-fetch round trip; `aria-pressed` correctly reads independently
  per format (selecting underlined-but-not-bold text shows Bold
  unpressed, Underline pressed, simultaneously).
- **Interview Prep tabs + Coach headline HTML fix + app-wide card/button
  density pass** (2026-08-18) — done, deployed to prod, verified live at
  every step via real headless-Chromium Playwright sessions against
  throwaway accounts. Four rounds of direct, iterative user feedback in
  one long session, each round shipped only after the previous one was
  confirmed working.
  **(1) Interview Prep restructured into real tabs**: Topics and
  Interview Questions were two stacked always-visible sections; now a
  folder-style tab strip (`TabStrip` in `InterviewPrepPage.tsx` —
  rounded-top-corner tabs, active tab gets a card-colored background
  plus a rainbow-gradient bottom edge instead of an ordinary border,
  reused for both the main Topics/Questions tabs and a second-level
  sub-tab strip) shows one at a time, `?tab=` in the URL alongside the
  existing `?role=` scope param. Each tab's Table of Contents is now
  scoped to just that tab's content (previously one combined TOC above
  both). A second-level sub-tab strip (only rendered once a scope has
  2+ real section/category groups — a single group means nothing to
  actually filter) filters both the TOC and the section's own card list
  down to one section/category at a time, addressing "too many
  questions to manage in one list" — `"all"` / a real value / `null`
  (the ungrouped bucket, matching `groupInterviewTopicsBySection`/
  `groupInterviewQuestionsByCategory`'s own convention) as the filter
  states, reset to `"all"` on scope change. Iterated through several
  rounds of visual feedback on the tab strip itself: pill/segmented
  buttons → real folder tabs (rounded top corners) → a darker
  `border-muted-foreground/30` line under the strip (the default
  `border-border` read as "very light") → a tight `gap-2` wrapper
  binding the main strip to its sub-strip instead of the page's normal
  `gap-6` → smaller `size="sm"` text on sub-tabs specifically.
  **(2) AI Career Coach headline rendering bug**: the "Your profile at a
  glance" card rendered `profile.headline` as a raw React text node —
  since Headline is rich-text HTML (see the RichTextEditor rollout
  entry above), the user saw literal `<span style="color:...">` markup
  on screen. Fixed with `RichTextDisplay` (same component
  `ProfileHeader.tsx` already uses). A related bug in the same area:
  `suggested-prompts.ts`'s "Improve my headline" chip embedded
  `profile.headline` directly into the literal prompt text sent as the
  user's own chat message on click — same raw-HTML leak, but into an
  actual composed chat bubble and the LLM's own context. Fixed with a
  new `frontend/src/lib/strip-html.ts` (`stripHtml()`, a detached
  `<div>` + `.textContent`, safe since it never executes embedded
  scripts on an unattached element and only ever runs on
  already-server-sanitized content).
  **(3) App-wide "reduce card/button margin" pass**, driven by several
  rounds of the user pointing at specific pages: per-item list cards
  (Experience/Education/Certifications/Career Goals/Career Highlights/
  Key Achievements/Peer Endorsements, Learning Log, Resume History,
  Opportunity Intelligence's job listings) got `p-4`/`p-3` → `px-4
  py-2`/`px-3 py-2` (horizontal unchanged, vertical cut), and dropped
  the `md:text-base` breakpoint bump on titles so they stay 14px at
  every width. User then flagged that "sub cards" (the rows) had
  shrunk but "main cards" (the section-level `Card` wrapper) hadn't —
  correct: the shared `Card`/`CardHeader`/`CardContent`/`CardFooter`
  (`components/ui/card.tsx`, used by ~33 files app-wide) still had
  their original `p-6`, untouched by the per-row sweep. Fixed centrally
  (`CardHeader`/`CardContent`/`CardFooter`: `p-6` → `px-6 py-4`/`px-6
  pb-4 pt-0`), which cascaded the reduction to every page automatically
  — Opportunity Intelligence's job-listing rows (previously skipped as
  "just an `<a>` link, no action-button row") got the same per-row
  treatment at the same time. Then a further request to shrink every
  button (text and icon) app-wide "similar to" the Show/Hide icon
  buttons already shrunk earlier in the session: the shared
  `buttonVariants` (`components/ui/button-variants.ts`) `size` variants
  were reduced (`sm`: `h-8`/14px text → `h-7`/12px text; `md`: `h-10` →
  `h-9`; `lg`: `h-12` → `h-10`, no current callers but kept
  proportional) — text size moved out of the cva base classes into each
  size variant specifically, since cva joins base+variant with plain
  clsx (not tailwind-merge), so two conflicting `text-*` utilities in
  one generated string have no reliable last-wins guarantee the way a
  `cn()` call would. This one change alone shrinks height/text for
  every one of the app's ~140 buttons automatically. Icon glyphs
  *inside* each button (Plus/Pencil/Trash2/Eraser/RefreshCw/Sparkles/X,
  `h-4 w-4` → `h-3.5 w-3.5`) were then shrunk file-by-file across ~20
  files to stay proportional — deliberately NOT touching icons outside
  a `<Button>` (nav rail icons, the footer chat send button, mobile
  menu icons, form checkboxes, decorative avatar/status icons), which
  are either not "buttons" in the everyday sense or belong to the app
  shell's separately-tuned fixed-size chrome (documented elsewhere in
  this file). A background agent attempted this file-by-file icon
  sweep first and hit a session/API limit mid-task with zero changes
  made (confirmed via `git status` before continuing) — finished by
  hand afterward, same scoping discipline, no shortcuts taken.
  **A real second-order bug caught by live verification, not
  review**: `MoveButtons` (`components/ui/move-buttons.tsx`) hardcoded
  its own `h-8` rather than inheriting the shared `Button` `sm` default
  — after the central `Button` change, per-item MoveButtons (28px via
  an explicit `className="h-7 w-7 p-0"` override already added earlier
  for a different reason) still worked, but *section-level* MoveButtons
  (no override, relies on the component's own default) stayed 32px,
  becoming taller than its now-28px neighboring Add/Edit/Clear/Collapse
  buttons in the same header row. Fixed by changing the component's own
  hardcoded default from `h-8` to `h-7` to track the shared default
  going forward, plus shrinking its own `ChevronUp`/`ChevronDown` icons
  to match. `CollapseToggle`/`MoveButtons` both gained an optional
  `className` prop (merged onto their internal `Button`(s)) specifically
  so per-item call sites could add a square `w-7 p-0` shape on top of
  the new shared height, without a second, parallel size system.
  Verified live throughout via real headless-Chromium Playwright
  sessions against throwaway accounts (tab switching, sub-tab
  filtering + TOC sync, the Coach headline round-tripping real
  bold/color formatting with zero literal HTML text anywhere on the
  page or in a sent chat message, measured padding/font-size/button
  dimensions in px on Career Profile/Interview Prep/Learning
  Intelligence/Opportunity Intelligence/Resume Intelligence/Dashboard/
  Settings/Login, and confirmed app-shell nav chrome was untouched) —
  every round typechecked/linted clean before being called done.
  Committed (`e26ab92`, frontend-only, no migration) and deployed to
  prod via `start-prod.ps1`; both `https://scaledbrain.com` and the
  local prod port returned a real `200` afterward.
- **Shared target-role scope, Welcome screen, app-wide accordion rollout,
  JD Tailoring conversation management, shared Dialog scroll fix, and a
  real Education-description data bug** (2026-08-20) — done, deployed to
  both dev and prod. A long, many-round session driven entirely by live
  usage feedback, landed as one commit.
  **Shared "active target role" scope**: previously every role-aware page
  (Career Profile, Resume Intelligence, Opportunity Intelligence,
  Learning Intelligence, Interview Prep, AI Career Coach) tracked its own
  `?role=` scope independently — picking a role on one page had no effect
  on any other. New `frontend/src/stores/target-role-scope-store.ts`
  (Zustand, `activeTargetRoleId: string | null`, persisted to
  `localStorage` under `"career-compass-active-target-role"` via an
  explicit `"master"` sentinel so "deliberately Master" is distinguishable
  from "never set") is now the single source of truth, read by every one
  of those pages. Each URL-scoped page restores from the store on a bare
  landing (no `?role=` already in the URL) and writes back to the store
  whenever its own scope changes — an explicit `?role=` in the URL (a
  bookmark, a shared link) still always wins over the stored value.
  Resume Intelligence's history list now filters by the active scope
  (previously showed every resume regardless of role) and its "Merge
  into" picker on `ResumeReviewCard` can target a *different* scope than
  the resume's own `target_role_id` — a resume uploaded generically can
  be merged into a specific Target Role Profile, confirmed live via a
  direct HTTP round trip (`ResumeMergeRequest.target_role_id` is now a
  required, explicit field rather than implicitly reusing the resume's
  own).
  **Post-login Welcome screen** (`/welcome`, `frontend/src/features/welcome/WelcomePage.tsx`):
  shows the quote-of-the-day plus a "which role are you working on?" role
  picker that sets the shared scope store directly; skipping defaults to
  Master. A user with zero target roles is redirected straight to
  `/dashboard` without ever seeing the picker, since there'd be nothing
  to choose from. Both `LoginPage.tsx` and `VerifyEmailPage.tsx` now
  navigate here instead of straight to `/dashboard`.
  **Accordion rollout, replacing every hide/show icon toggle app-wide**:
  Dashboard's 7 cards, Career Profile's 9 sections, Skill Intelligence's 3
  sections, and Interview Prep's Topics/Questions all converted to the
  same single-open-accordion pattern already established elsewhere in
  this app — one `expandedX: string | null` lifted to the page, a
  click-anywhere-on-header row (`role="button"` + keyboard handling) with
  nested interactive controls (Add/Edit/Clear/MoveButtons) each wrapping
  their own `onClick` in `stopPropagation()`, and a chevron replacing the
  old Eye/EyeOff icon. Every card/section starts **closed** except
  Career Profile's Executive Summary, which starts **open** per explicit
  request — still part of the same single-open accordion, just the
  default. `components/ui/collapse-toggle.tsx` was deleted outright once
  its last real usage was converted (confirmed zero remaining references
  first). New `frontend/src/components/ui/clamped-content.tsx`
  (`ClampedText`/`ClampedRichText`) is a separate, distinct pattern used
  in two places: Experience entries show only title/company+location/
  date-range by default and reveal the full rich-text description only
  when the row itself is clicked (fully hidden, not clamped); Interview
  Prep's AI-Suggested Answer stays always-visible but clamped to 3 lines
  with a Show more/less link that only appears if the content actually
  overflows (`scrollHeight`/`clientHeight` measured once on mount, not
  on every toggle, so un-clamping doesn't lose the "was this ever
  overflowing" flag).
  **JD Tailoring conversation management** — three genuinely distinct,
  coexisting actions clarified through several rounds of the user's own
  follow-up corrections: whole-session delete (pre-existing), a new
  "Clear conversation" action (`DELETE
  .../sessions/{id}/messages`, wipes every message but keeps the session
  row itself), and per-message delete (`DELETE
  .../sessions/{id}/messages/{message_id}`, a hover-revealed trash icon
  on each `MessageBubble`) — the user explicitly wanted all three, not
  one replacing another. Both new repository methods
  (`JdTailoringMessageRepository.delete_all_for_session`/`delete`) use a
  single SQLAlchemy `delete(...)` statement, not a per-row loop, since
  this table has no `deleted_at` column to soft-delete through. Also
  fixed in the same area: `useDeleteJdTailoringSession`'s cache
  invalidation was matching by key *prefix*, so deleting a session also
  refetched `KEYS.messages(deletedSessionId)` for an instant, throwing a
  harmless-but-real 404 into the console — narrowed to `exact: true`.
  A separate, stale-message report ("Groq's free-tier rate limit was
  reached. Try again in about 25 seconds." persisting across many
  logout/login cycles) turned out to be genuinely-persisted state working
  exactly as designed — the error text itself is real and correctly
  stored, it just had no time context, so a relative-time prefix
  (`formatRelativeTime` in `date-format.ts`) now reads "Last attempt (3
  hours ago): Groq's free-tier..." instead of the bare message.
  **Resume generation validation**: both the Career Profile "Download
  Resume" flow and JD Tailoring's tailored-resume generation now refuse
  to produce a document with a section the user has explicitly toggled
  "included" but which has zero actual content —
  `ResumeExportService.find_empty_included_sections()` — raising a clear
  `RESUME_SECTION_INCLUDED_BUT_EMPTY` error instead of silently emitting
  a resume with a blank heading. JD Tailoring's path uses this inside its
  existing soft-fail pattern (persists `status="failed"` with the real
  message rather than a raw 500).
  **Settings polish**: every Settings sub-page gained a "← Back to
  Settings" link (new `SettingsBackLink.tsx`) above its card; the bare
  `/settings` landing page was rebuilt from a passive instructional
  message into real clickable category cards (icon, label, purpose line
  from `nav-items.ts`), gated the same way the Right Nav's own sub-nav
  already gates Platform Admin. The AI-related icon used consistently
  everywhere in the app (Bot, not Sparkles) now also covers the landing
  page's "governed AI coach" card, the footer chat composer's send
  button, and AI Career Coach's own nav icon/avatars — a single visual
  language for "this is the AI," not per-page choices.
  **Shared `Dialog` component had no height cap at all** — direct report:
  editing an Experience entry with 5-6+ bullets grew the popup taller
  than the viewport with the Save button (and the dialog's own bottom
  edge) completely unreachable, no scroll affordance anywhere. Since
  every Add/Edit popup app-wide (~20+ call sites) shares this one
  component, fixed once centrally rather than per-caller: the box is now
  `max-h-[85vh] flex flex-col`, with the title/close-button header as a
  `shrink-0` block that never scrolls and `{children}` wrapped in its own
  `overflow-y-auto` body. Verified live: dialog height caps at exactly
  85% of viewport height, the header stays fixed and reachable, the body
  scrolls independently of the page (`window.scrollY` stays 0), and a
  genuinely long description's Save button — confirmed clipped before
  scrolling via real bounding-box math, not just `isVisible()` — becomes
  reachable and functional after.
  **A real, previously-invisible data bug found live**: Education entries
  were showing the exact same text twice — once in the "degree,
  field_of_study" subtitle line, once again duplicated as the
  description directly below it, inflating the card's height for no
  reason. Root-caused via direct `psql` inspection (not guessed): the
  resume-extraction AI prompt's general "if an entry has no bullet
  points, use its existing short text as-is" rule was being applied to
  Education specifically, where that "existing short text" is almost
  always just the degree line itself — already fully captured in its own
  structured field — so the LLM was writing a bullet that restates the
  degree verbatim into `description`. This existed in real historical
  data all along but was only ever invisible because Education's
  description field was write-only in the UI until the 2026-08-17 rich
  text rollout started rendering it for the first time. Fixed two ways:
  (1) the extraction prompt (`RESUME_EXTRACTION_PROMPT_TEMPLATE` in
  `scripts/seed_platform_defaults.py`) now explicitly forbids restating
  degree/field_of_study/institution into `description` — it must be
  `null` unless the source resume has genuinely separate content (GPA,
  honors, coursework, thesis, activities) — re-seeded as prompt version
  27 in both dev and prod; (2) the actual duplicate/junk data (10 rows
  in dev, 5 in prod — either an exact "• " + degree restatement or a
  bare empty `<br>` placeholder) was cleared directly via a scoped SQL
  `UPDATE ... SET description = NULL` matched only on those two narrow
  patterns, confirmed via a read-only-JWT verification against the real
  affected dev account that every entry now round-trips `description:
  null`. No code bug existed in the Education UI itself — it was
  correctly rendering exactly whatever was stored, confirmed by manually
  adding a description-less entry through the real UI and observing a
  normal-height, single-duplicate-free card.
  **Settings > Account**: reordered to always be the *last* card/nav
  entry (after Platform Admin, which only some users even see) instead
  of sitting third, and restyled with a solid destructive-red background
  and white text (`bg-destructive`/`text-destructive-foreground`,
  reusing the same design tokens the destructive Button variant already
  defines) so the account-deletion category visually stands apart from
  every other, non-destructive Settings category.
  Verified live throughout via headless-Chromium Playwright against
  throwaway Enterprise accounts (created via the low-level `/tenants`
  primitive, deleted via `DELETE /identity/me` afterward): the Dialog
  scroll fix's full round trip (add a 10-bullet Experience entry, scroll
  within the dialog body only, Save succeeds and the entry appears); the
  Settings Account card's real computed styles (`background-color: rgb
  (206, 39, 39)`, white text) versus a normal card's white background/
  dark text, and its last-position ordering; and a blank-description
  Education entry rendering cleanly with no duplicate text. 543 backend
  unit tests passing, mypy clean across all 265 `app/` source files,
  frontend `typecheck`/`lint`/`build` all clean. Committed and pushed to
  `origin/main`; deployed to prod via a full backend+frontend image
  rebuild and restart (no new Alembic migration this session — only the
  seed-script prompt re-seed and the direct, narrowly-scoped Education
  data cleanup, both already applied to prod ahead of the code deploy).
- **Platform Identity integration** (2026-08-25) — done, verified live
  in dev; prod not yet deployed. The sibling `enterprise/platform` repo
  is a new federated identity/entitlements service for the company's
  growing multi-product portfolio (Career Compass AI is product #1) —
  see `docs/adr/ADR-010-platform-identity-integration.md` for the
  design and the platform repo's own ADR-001/ADR-002 for the
  company-wide decision. This repo's own signup/login/RLS/session model
  is **completely unchanged** — the integration is a one-time exchange,
  not native token consumption. New: `platform_account_id` on `User`
  (unique per tenant, not globally — the real account this launches
  with already spans a Personal tenant and a separate Enterprise
  `scaledbrain` tenant), `platform_org_id` on `Tenant` (globally
  unique), migration `3be0e5e5f7f6` (hand-trimmed from a much larger
  raw `--autogenerate` diff that also proposed dropping ~10 unrelated
  indexes/constraints — functional indexes and the `search_vector`
  generated column's `NOT NULL` don't perfectly round-trip through
  SQLAlchemy's declarative metadata, which autogenerate otherwise reads
  as "these were removed"; only the two real column+index additions
  were kept). New public endpoint `POST /identity/platform-handoff`
  (`PlatformHandoffService`,
  `app/adapters/identity_providers/platform_token_verifier.py` for RS256
  signature verification via `pyjwt[crypto]`, a new explicit dependency
  — `cryptography` was already present transitively, likely via
  `firebase-admin`, but declaring it explicitly is the correct fix, not
  relying on that). Tenant resolution branches on where the platform
  entitlement came from: org-scoped resolves via `Tenant.platform_org_id`
  (a real `ORG_NOT_PROVISIONED` error if not yet linked — never
  fabricates a tenant for an org); direct/Personal resolves via the
  *existing* `derive_personal_subdomain(email)`, JIT-creating a new
  Personal tenant through the *existing*
  `RegisterTenantService.execute_with_hashed_password` exactly as the
  real email-verification signup flow already does. Deliberately does
  **not** JIT-create a second user in an already-existing org-linked
  tenant with no matching user — this app has no multi-user-per-tenant
  invite flow anywhere else (every Enterprise tenant today has exactly
  one user), so that case is a real `NO_MATCHING_USER` error rather
  than silently inventing multi-user support as a side effect. A
  platform-provisioned user gets an unusable random local password
  (`hash_password(secrets.token_urlsafe(32))`) — their real login path
  is the platform handoff from the moment their row is first created.
  **Verified with a real cross-repo end-to-end test, not just unit
  tests**: logged into Platform Identity as a real (throwaway) account,
  handed the resulting token to this repo's new endpoint, confirmed it
  JIT-provisioned a brand-new Personal tenant+user, the returned CCAI
  token worked against a real protected endpoint (`GET /identity/me`),
  `platform_account_id` persisted correctly, and a second handoff with
  a fresh platform token found and reused the same tenant/user rather
  than duplicating it. Negative cases also verified live: an account
  with no active `career_compass_ai` entitlement is rejected
  (`403 NO_ENTITLEMENT`, zero tenant/user created), and a tampered
  token is rejected (`INVALID_PLATFORM_TOKEN`). 624 pre-existing unit
  tests still passing (2 pre-existing, unrelated failures in
  `test_config.py` — one asserts a stale `jwt_access_token_expire_minutes`
  default that real dev `.env` already overrides to 15, the other
  constructs `Settings(app_env="production")` without a real JWT
  secret and correctly trips the production-placeholder-secret guard
  added in an earlier session; neither touched by this change), mypy
  strict clean across all 10 new/changed files. Local password login
  (`POST /identity/login`) is **unchanged and still fully enabled** —
  per the platform repo's own ADR-002, it only gets disabled after the
  handoff path is confirmed working for the real
  `bcmaharana@hotmail.com` account specifically (today's verification
  used a throwaway test account); that real-account migration
  (Phase 2.5 on the platform side) hasn't happened yet.
- **Local Ollama models fully retired (chat + CIKG semantic search)**
  (2026-09-08) — done, deployed to both dev and prod. Follow-on from
  the Oracle Cloud migration (see project memory's
  `project_scaled_brain_platform_architecture` entry for that work) —
  prod's Oracle Always Free VM (2 shared ARM cores, no GPU) can never
  run Ollama, which had already sunset `qwen2.5:7b`/`qwen2.5:3b` in
  prod only (`RETIRED_MODELS_IN_PRODUCTION`, kept active in dev). Two
  real gaps surfaced discussing that: (1) `qwen2.5-coder:7b`/`qwen2.5-coder:3b`
  were never added to that prod-only retirement set at all — they
  stayed `status="active"` and selectable in prod's Settings > AI
  Model despite prod never having Ollama installed, meaning picking
  either there would fail at request time; (2) once local chat models
  could never work in prod, there was no real feature-parity reason
  left to keep any of the four selectable in dev either. Decided,
  given both: drop all four everywhere, and also remove CIKG semantic
  search's vector-similarity signal (Ollama's `nomic-embed-text` was
  the *only* embedding provider ever actually wired up — the paid
  alternative `cikg-semantic-search.md` originally scoped, Voyage AI,
  was never built — so prod-side search was already graph+full-text
  only in practice; dev didn't need to keep exercising a path prod
  could never use).

  **Removed from MODEL_CATALOG entirely** (`scripts/seed_platform_defaults.py`)
  — replaced the old prod-only `RETIRED_MODELS_IN_PRODUCTION` scheme
  with `LEGACY_OLLAMA_MODELS`, sunset unconditionally in every
  environment (not gated on `settings.is_production`) — a one-time
  step since seeding is additive-only and already-seeded rows don't
  just disappear when removed from the catalog list. **CIKG search**
  (`app/application/career_intelligence/search_service.py`): the
  vector-similarity step (embedding the query, `SearchRepository.vector_search`)
  removed from `SearchService.search()` entirely — search is now
  graph traversal + full-text only, permanently, matching what prod
  already ran in practice. **DI wiring removed**
  (`app/api/dependencies.py`): `get_ollama_provider`/`get_ollama_embedding_provider`/
  `get_embedding_indexing_service` deleted (the last was dead code via
  DI already — only `scripts/embed_cikg_content.py` used
  `EmbeddingIndexingService`, constructing it directly, not through
  this module); `get_llm_service`'s `providers` dict lost its
  `"ollama"` entry; `get_search_service` lost its embedding-model/
  embedding-provider params to match `SearchService`'s new
  constructor; `get_embedding_model_repository`/
  `get_content_embedding_repository` deleted too once nothing else
  referenced them. **System Status** (Dashboard widget) dropped its
  Ollama row (`check_ollama` no longer called from
  `SystemStatusService.check_all()` — it would have permanently shown
  "down" for a service that will never run again).

  **Per explicit instruction, implementation files were kept, not
  deleted** — each now carries a "NOT CURRENTLY WIRED INTO THE APP"
  note explaining why and exactly what reactivating it would take:
  `app/adapters/ai_providers/ollama_provider.py` (chat),
  `ollama_embedding_provider.py` (embeddings, plus the Voyage AI
  paid-provider path if that's ever built instead),
  `scripts/embed_cikg_content.py` (still works standalone if Ollama is
  manually reinstalled), `app/core/config.py`'s `ollama_base_url`/
  `cikg_embedding_model`/`cikg_embedding_dimensions` settings, and
  `checkers.py`'s `check_ollama()`. `ai_platform/schemas.py`'s
  `_DISPLAY_NAMES` map also kept its 4 qwen entries (pre-2026-09-08
  `ai_invocations` rows still reference these model names and would
  otherwise render the raw string in any invocation-history view).

  **`start-dev.ps1`**: the "Starting Ollama" block (auto-launching
  `ollama serve` on every dev-stack start) removed entirely, along
  with the header comment describing it.

  **Tests updated to match**: `test_cikg_search.py`'s
  `_make_search_service` and `TestSearchServiceFusion` no longer pass/
  construct an embedding model or provider; the two vector-specific
  tests (`test_degrades_gracefully_when_embedding_provider_fails`,
  `test_no_embedding_model_indexed_skips_vector_step_silently`) were
  deleted outright (the code path they tested no longer exists), and
  the graph-vs-fulltext-vs-vector fusion test was narrowed to
  graph-vs-fulltext only. `TestEmbeddingIndexingService` (unrelated —
  tests `EmbeddingIndexingService` itself, still real/functional code
  behind `embed_cikg_content.py`) was left untouched.
  `test_system_status_service.py` dropped every `ollama_check` param/
  assertion and the dedicated `test_ollama_down_reports_non_docker_fix_command`
  test.

  This was also a case study in the same class of gap the qwen-coder
  oversight itself was: a per-environment retirement scheme
  (`RETIRED_MODELS_IN_PRODUCTION`) is easy to under-populate silently,
  since nothing fails loudly when a new catalog entry needing the same
  treatment is added later — worth remembering before reaching for
  that pattern again versus a real removal.
- **Diagram editor: manually drawn lines snap to shapes** (2026-10-05)
  — done, committed as `805a059`, pushed to `origin/main`, and deployed
  to production on the Oracle VM. Manual line and arrow endpoints snap
  to the nearest shape outline within 28 canvas units, show a blue snap
  cue while dragging, and persist a shape reference plus normalized
  anchor coordinates. Attached endpoints follow shapes as they move,
  resize, and rotate; moving an endpoint away or deleting its shape
  detaches it while retaining the endpoint's current position. The
  feature works both while drawing a line and when editing an existing
  line endpoint. Backend diagram validation accepts the attachment
  metadata only when its shape and both anchor coordinates are present
  and references a shape in the same diagram. Frontend production build
  and ESLint pass; production images rebuilt with
  `./infra/oracle-start.sh`, migrations/seed completed, all five stack
  containers are running, and `https://career.scaledbrain.com` returned
  HTTP 200. The Oracle checkout had pre-existing executable-bit-only
  changes to four scripts; they were left untouched. Frontend build
  still prints the existing large-chunk advisory.
- **Public video embeds and diagram snap-cue follow-up** (2026-10-05)
  — committed as `a8f08d7`, pushed, and deployed to the Oracle
  production stack. Added a shared public `VideoEmbed` renderer used by
  public article and showcase pages; it converts standard YouTube watch,
  short/share, and embed links (plus Vimeo page/embed links) to provider
  iframe URLs, forces HTTPS, and falls back to a safe external link or an
  invalid-link message for malformed inputs. Editor labels now request
  a normal video URL rather than only an embed URL. The diagram snap
  marker no longer updates on ordinary pointer movement; it appears only
  while drawing or dragging a line endpoint and is hidden in read-only
  diagrams, fixing the hover circle appearing on the shared article.
  Frontend build/lint passed; Oracle deploy script completed,
  frontend accepted connections, and all five production containers are
  running at `a8f08d7`. Browser Use could not inspect the linked article
  before deployment, but the user checked the same page after deployment
  and confirmed that both the video and read-only diagram cursor issues
  are fixed. The exact stored video URL/provider was not recorded;
  provider-specific handling may be needed for unsupported providers or
  videos that disallow embedding.
- **Workspace Markdown documentation audit** (2026-10-05) — scanned
  all 86 `.md` and 14 `.mdx` files under `enterprise` (including hidden
  directories, excluding Git internals and generated dependency/build
  trees) for diagram/editor and production-deploy references. Updated
  `docs/architecture/frontend-architecture.md` to replace its obsolete
  Phase 0.2 placeholder-app description and document the diagram editor's
  current product-specific integrations and snapping behavior. Updated
  `docs/runbooks/oracle-migration.md` with the repeatable post-migration
  deployment and verification process. Clarified this file's old
  `start-prod.ps1` details as laptop-stack history/rollback only and
  removed the now-stale assertion that production depends on local
  Ollama. Other `diagram` references found were conceptual architecture
  diagrams or unrelated projects; past deploy notes in this history
  remain accurate for their dates and were not rewritten.
- **Diagram canvas and rich-text bullet enhancements** (2026-10-06) —
  committed/pushed as `a2720f4` and deployed to Oracle production.
  Expanded the
  diagram scene from 900 to 1600 logical units and made the stage scale to
  its full container width. Empty diagrams no longer reserve the old
  500-unit canvas, and occupied canvases now keep only 20 units below
  their last object. Manually drawn lines route through an elbow when
  their endpoints have different vertical positions. Shape text now has
  font-family options and is edited through the shared rich-text editor;
  diagrams keep plain text for accessibility plus sanitized HTML for
  selection-level formatting. The UI renders a client-side allowlisted
  subset while the backend sanitizes `text_html` on save.

  Fixed shared list-style persistence by allowing the existing
  `list-style-type` style on `<li>` in the backend rich-text sanitizer,
  matching the shared toolbar's per-item output. Added a toolbar control
  to remove active bullets/numbering. Published UI-kit `0.2.17` via
  commit `95cbe3a`; Career Compass AI's package manifest and lockfile now
  use that exact package release. UI-kit typecheck/build passed;
  Career Compass AI frontend lint/build and backend Python compilation
  passed. The Oracle deployment script rebuilt both app images, applied
  migrations (none pending), completed the idempotent seed, and reported
  the frontend accepting connections. All five production containers are
  running and `https://career.scaledbrain.com` returned HTTP 200. The
  four known remote mode-only script changes remain preserved. UI
  interactions were not browser-verified in this deployment; the user
  should check the six requested behaviors in the editor.
- **Shape text editor overlay** (2026-10-06) — committed/pushed as
  `a4c90fc` and deployed to Oracle production. Moved the shape rich-text
  editor from the canvas's `overflow-hidden` container into a fixed
  document-level portal with high stacking order. The overlay measures
  its rendered size and stays next to the edited shape, repositioning on
  scroll/resize and moving above a low shape when there is insufficient
  room beneath it. This fixes clipping of the toolbar, action buttons,
  and editable text near the bottom of the canvas. Frontend lint/build
  passed; the deployment script completed, frontend accepted connections,
  all five production containers are up, and `https://career.scaledbrain.com`
  returned HTTP 200. Preserve the same four existing Oracle checkout
  mode-only changes.
- **Diagram multi-shape selection and clipboard** (2026-10-06) —
  committed/pushed as `e88de9f` and deployed to Oracle production.
  Shift-click
  toggles shapes into/out of a selection, whose members move and transform
  together. Copy/Paste duplicates all selected shapes with their relative
  positions intact; Delete removes all selected shapes and detaches their
  manual line endpoints while removing connected graph edges. Toolbar
  formatting remains applied to the active shape and the UI says so.
  Frontend build/lint passed; Oracle deployment completed, all five
  containers are running, and `https://career.scaledbrain.com` returned
  HTTP 200. The four pre-existing executable-bit-only changes on the
  Oracle checkout remain preserved.
- **Mobile diagram fit-to-width and zoom** (2026-10-06) — Read-only
  diagrams now fit the available viewport width at default zoom and retain
  their aspect ratio, so the full canvas is visible without horizontal
  scrolling. Added 50%–200% zoom controls for inspecting small labels;
  zoomed content scrolls inside the viewport. This replaces the previous
  1200px minimum-width behavior from `40a5a18`, which improved text size
  but cropped the canvas on mobile. Follow-up: scale inline pixel/point
  font sizes in sanitized shape HTML by the same scene factor; otherwise
  selected rich-text spans retain desktop sizes and can clip inside
  mobile-sized shapes. Long rich-text words can also wrap inside the shape.
  Frontend build/lint passed. Follow-up commit `7c81c8f` was deployed with
  `./infra/oracle-start.sh`; all five containers are up and public HTTPS
  returned HTTP 200. The original fit-to-width deploy was `b2f078c`.
- **End-of-day sync and cleanup** (2026-10-06) — Local `main`, GitHub
  `origin/main`, and the Oracle checkout all matched `6ce034b` before this
  docs-only closeout. Oracle production has all five containers running;
  the public site returns HTTP 200. At the initial check, local Vite was
  stopped and Docker Desktop unavailable. After the user started Docker
  Desktop, `docker compose -f infra/docker-compose.yml up -d` restored all
  four local services (Postgres, Redis, MinIO, backend); containers are up,
  health checks pass, and backend OpenAPI/MinIO endpoints return HTTP 200.
  Started Vite from the current workspace source at
  `http://127.0.0.1:5173/`; it returns HTTP 200. Removed the ignored
  generated `frontend/dist` output and kept dependencies installed. The
  four known Oracle-only executable-bit changes remain untouched.
- **Public page side gutters** (2026-10-06) — Public article and
  showcase pages now use near-full mobile width with 8px outer gutters,
  and 90% viewport width on desktop. Public cards reduce their horizontal
  padding to 12px on phones and 16px at wider widths, so page and card
  insets do not compound. Frontend build/lint passed. Commit `99da3c9`
  was pushed and deployed using `./infra/oracle-start.sh`; all five
  containers are up, and the public site returned HTTP 200. The four
  existing Oracle mode-only changes remain intact.
- **Diagram canvas border visibility** (2026-10-06) — In
  `frontend/src/features/diagram/DiagramCanvas.tsx`, the canvas border is
  conditional on edit mode; read-only article and showcase diagrams have
  no editor frame. Updated `docs/architecture/frontend-architecture.md`.
  Frontend build/lint passed. Commit `977cf31` was pushed and deployed via
  `./infra/oracle-start.sh`; all five production containers are up and
  `https://career.scaledbrain.com` returned HTTP 200. The four existing
  Oracle mode-only changes remain intact.
- **Diagram marquee and mixed-object selection** (2026-10-06) —
  `frontend/src/features/diagram/DiagramCanvas.tsx` now starts a drag
  selection when the user drags on empty canvas space. It selects rotated
  shape bounds plus manual line/arrow and connector paths; Shift-click
  continues to add/remove individual objects. Arrow/line hit strokes were
  widened. Copy/Paste now duplicates selected shapes, lines, and
  connectors together, remapping connections to copied shapes; Delete
  removes the whole mixed selection and detaches remaining line endpoints
  from deleted shapes. Architecture behavior is recorded in
  `docs/architecture/frontend-architecture.md`. Frontend production build
  and lint passed; the build retains the existing large-main-chunk advisory.
  Feature commit `a705288` was pushed and deployed with
  `./infra/oracle-start.sh`. All five production containers are up; both
  the Oracle VM's local frontend and public `https://career.scaledbrain.com`
  returned HTTP 200. The workstation's first public request had a DNS
  resolution failure, so the public check was repeated successfully from
  the Oracle VM. The four pre-existing Oracle mode-only changes remain
  intact.
- **Not yet started**: Phase 8 onward through Phase 9 (Phase 4.5.2+ —
  CIKG MVP 3/4/5 — also not started; see
  `docs/architecture/cikg-mvp-roadmap.md`). Domain list in
  `docs/architecture/system-overview.md`; that doc doesn't enumerate a
  numbered phase-by-phase roadmap the way this section does — the phase
  numbers (1 Identity, 2 Career Profile, 3 Skill Intelligence, 4 AI
  Platform real wiring, 4.5 CIKG Foundation, 5 Resume Intelligence, 6
  Opportunity Intelligence, 7 Learning Intelligence, 8 AI Career Coach) are tracked
  here and in project memory only.

## Working conventions this user expects

- Complete, real code — no pseudo-code, no placeholders.
- **Persist every change for future sessions**: update this `CLAUDE.md`
  in the same work item with what changed, the relevant implementation
  locations/design details, verification performed, commit/push state,
  production deployment status, and any known caveats. Do not rely on
  chat history as the only record. Keep the most recent product-change
  notes near the end of the build history, and update an earlier note
  if follow-up work changes its outcome.
- **Career Compass AI production deploys use the Oracle VM**, not the
  old Windows laptop prod stack. The production app is
  `https://career.scaledbrain.com`. The VM is `ubuntu@129.80.178.33`;
  from this Windows workstation SSH with
  `-i "$env:USERPROFILE\.ssh\oracle-career-compass-private.key"`.
  The VM checkout is `~/career-compass-ai`, on `main`. Standard deploy
  sequence: verify local changes/build as appropriate; commit and push
  `main` to `origin`; SSH to the VM; from that checkout run
  `git pull --ff-only origin main && ./infra/oracle-start.sh`. That
  script uses both `infra/docker-compose.prod.yml` and
  `infra/docker-compose.oracle.yml`, rebuilds/recreates backend and
  frontend, waits for Postgres, applies Alembic migrations, runs the
  idempotent platform seed, and waits for frontend port 8080. Verify
  with `docker compose -f infra/docker-compose.prod.yml -f
  infra/docker-compose.oracle.yml ps` on the VM and an HTTP 200 from
  `https://career.scaledbrain.com`. Do not use `start-prod.ps1` for
  this target; it controls the legacy laptop stack. The Oracle checkout
  has had pre-existing mode-only modifications (100644→100755) on
  `infra/oracle-start.sh`, `infra/oracle-stop.sh`,
  `infra/setup-cloudflared-oracle.sh`, and
  `migration/import-prod-data.sh`; preserve them and never discard or
  reset them as part of a deploy. The full repeatable human runbook is
  `docs/runbooks/oracle-migration.md` under "Ongoing application
  deployments". A documentation-only memory update does not require
  rebuilding/restarting production.
- Claims of "this works" should be backed by actually running it
  (migrations against a real DB, live HTTP calls, real test runs) —
  this user has caught multiple real bugs specifically *because*
  changes were verified live rather than just reasoned about. Keep
  doing that.
- Update `docs/adr/` when a real architectural decision changes;
  update `docs/architecture/` when a design detail changes; don't let
  these drift from what's actually implemented.
- The user is on Windows, using Docker Desktop + Docker Compose for the
  backend and native `npm run dev` for the frontend. Assume that
  environment unless told otherwise.

## 2026-10-28 — allowing larger diagram shapes

- Diagram shape resizing now supports up to 1600 px wide and 10000 px tall,
  aligned with the canvas bounds in `frontend/src/features/diagram/DiagramCanvas.tsx`.
  The backend payload schema accepts the same dimensions, and a regression
  test covers sizes beyond the previous 500x400 limit.
- Frontend typecheck and targeted ESLint passed. Direct backend schema
  validation passed; pytest could not start because the local environment is
  missing `firebase_admin`, imported by the shared test setup.
- Commit `6a20b86` was pushed to `origin/main` and deployed to the Oracle VM.
  All services are running and `https://career.scaledbrain.com/profile` returns
  HTTP 200.

## 2026-12-19 — Knowledge Hub infographic templates

- The diagram editor has a searchable 62-icon catalog and four editable
  infographic starters: a four-stage workflow, milestone timeline,
  comparison cards, and KPI dashboard. The KPI template's sample values are
  explicitly labeled. Knowledge Hub article diagrams support JPEG, PNG, and
  WebP image uploads (5 MB maximum); image assets are private, receive fresh
  signed URLs for article/public reads, and are cleaned up when removed or
  when the owning account is deleted.
- The frontend production build passed. The focused backend suite passed
  (64 tests), as did targeted mypy and Ruff checks (excluding existing
  E501/UP037 findings in the selected files).
- Commits `385b018` and `f65012b` were pushed to `origin/main` and deployed
  to the Oracle VM with `infra/oracle-start.sh`. The follow-up allows
  dimensions down to 1 unit for decorative infographic shapes. The backend
  accepts a 12x5 shape, production containers are running, and
  `https://career.simpleleanagile.com/` returned HTTP 200.
- Architecture documentation is in `docs/architecture/frontend-architecture.md`.

## 2026-10-07 — clickable URLs in rich text

- Bare `http://` and `https://` URLs in saved rich-text content now render
  as clickable links in the shared `@bcmaharana/ui-kit` `RichTextDisplay`.
  Explicit anchors are preserved; URLs inside anchors and code are skipped.
- Career Compass AI uses that shared display for its articles, showcase
  pages, profile, interview, and learning content. Diagram shape labels
  bypass it, so `frontend/src/lib/linkify-plain-urls.ts` applies the same
  conversion there; read-only shape links receive pointer events, while
  editor shape labels continue to pass pointer events through to the canvas.
- Updated `docs/architecture/frontend-architecture.md` accordingly.
- The ui-kit source change was pushed to GitHub as `e202c54` and the version
  was bumped to `0.2.18`; the package workflow will publish it when the
  repository's release automation runs. For production builds, the required
  GitHub Packages token must be present in the live file
  `career-compass-ai/infra/.env` as `GITHUB_PACKAGES_TOKEN` (classic PAT,
  `read:packages` scope only). The committed template
  `career-compass-ai/infra/.env.example` is intentionally not the live secret
  file; it is a template only. Without the real token loaded into the shell
  used for the Oracle deploy, the Docker frontend build cannot install
  `@bcmaharana/ui-kit` from GitHub Packages and the Oracle VM redeploy cannot
  complete. The production deployment was successfully rebuilt and verified on
  the Oracle VM after sourcing the live `.env` file before running the deploy.
