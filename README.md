# CTMA LIMS Server

A SQL-backed, multi-team LIMS server for source tracking, sample workflows, experiment assignment, and result capture with strict role-based access.

## Implemented Requirements

- Distinct source categories (`PATIENT`, `MOSQ` for Mosquitoes, `MICRO` for Microorganisms, `ENV`, `OTHER`) for clear organization.
- Source-to-sample workflow with experiment assignment and result linkage.
- Experiment workspace with source-mode filtering, editable experiment templates, editable experiments, assignment tracking, and result capture.
- Sources and samples are editable after creation (not fixed records).
- Team isolation and per-source ACL grants to users/teams.
- Mosquito source records can be linked to GeoData waypoints for traceable field origin.
- Multi-leader team governance: team leads can manage team membership and roles.
- Team creation restricted to `ADMIN`; all authenticated users can view team composition.
- GeoData waypoint storage with SQL-backed CRUD and map/list visualization for mosquito mode.
- Confidential source handling: lab workers can use samples without direct patient details.
- Role-based access with 4 roles: `ADMIN`, `MANAGER`, `SCIENTIST`, `TECHNICIAN`.
- Account registration + admin approval flow before first login.
- Bootstrap admin can be created from environment on first start; production should use a strong generated password, not `admin/admin`.
- SQL storage via SQLite (`sql/schema.sql`).
- Multi-page web app UI with topbar/menu, mode-based sample views, popup forms, and dedicated pages.

## Role Model (Best Practice-Informed)

The role model follows least-privilege and role separation principles:

- `ADMIN`: platform administration, account approvals, all-data visibility.
- `MANAGER`: team-level governance, source creation/access grants, operational oversight.
- `SCIENTIST`: experiment design/assignment and scientific read/write within authorized scope.
- `TECHNICIAN`: execution-focused role for sample operations and result entry.

Reference guidance used for this choice:

- NIST RBAC model: https://csrc.nist.gov/projects/role-based-access-control
- NIST least privilege control (AC-6): https://nvd.nist.gov/800-53/Rev5/control/AC-6
- OWASP authorization guidance (deny-by-default, least privilege): https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- HIPAA “minimum necessary” principle (for patient data exposure minimization): https://www.hhs.gov/hipaa/for-professionals/privacy/guidance/minimum-necessary-requirement/index.html

## Stack

- Node.js 22+ (tested with Node 25 runtime)
- Built-in `node:sqlite` for SQL persistence
- `nodemailer` for SMTP mail delivery

## Run

```bash
npm start
```

Server starts on `http://localhost:3000`.

## Docker

The current Docker setup keeps the safest architecture for this codebase:

- one application container
- one persistent Docker volume for the live SQLite database
- one persistent Docker volume for exported backups

Why not a separate DB container?

- SQLite is an embedded database, not a standalone database server
- forcing it into a second container would add complexity without improving reliability
- the correct isolation point here is persistent volumes, not a fake DB service

### Start with Docker

```bash
docker compose up -d --build
```

App URL:

- `http://localhost:3000`

### Stop

```bash
docker compose down
```

### Persistent storage

Docker volumes created by Compose:

- `ctma_lims_data` -> live SQLite database at `/app/data/lims.db`
- `ctma_lims_backups` -> backup files at `/app/backups`

This means:

- rebuilding the image does not delete the database
- backups created in the admin UI stay persisted outside the container filesystem

### Environment in Docker

Compose injects:

- `DB_PATH=/app/data/lims.db`
- `BACKUP_DIR=/app/backups`
- `PORT=3000`

Your SMTP settings still come from `.env`.

## Production Deployment

This repo now includes a deployment path aligned with the current `gbl-server` setup:

- bare Git repo + `post-receive` deploy hook on the server
- private Node service on `127.0.0.1:4101`
- host `nginx` reverse proxy for `https://lims.gbl-blife.com`
- persistent SQLite data under `/home/ctma/apps/ctma-lims/shared/`

Main deployment files:

- [`DEPLOYMENT.md`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/DEPLOYMENT.md)
- [`scripts/bootstrap-remote.sh`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/scripts/bootstrap-remote.sh)
- [`deploy/post-receive`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/deploy/post-receive)
- [`deploy/runtime/ctma-lims.env.example`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/deploy/runtime/ctma-lims.env.example)
- [`deploy/nginx/lims.gbl-blife.com.conf`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/deploy/nginx/lims.gbl-blife.com.conf)

Docker remains available as an optional path via [`docker-compose.prod.yml`](/Users/emilevancauwenberghe/Documents/ongoing/CTMA_LIMS/docker-compose.prod.yml), but it is not used on `gbl-server`.

## Web App Pages

- `/login.html`: login and account registration
- `/dashboard.html`: global metrics with active source mode
- `/sources.html`: source dataframe filtered by mode + popup source creation
- `/samples.html`: sample dataframe filtered by mode + popup sample creation from sources
- `/experiments.html`: mode-filtered experiment list + template builder + popup details/editing
- `/geodata.html`: geodata workspace in `MOSQ` mode with interactive map (pan/zoom/click-to-prefill) + editable waypoint dataframe (right 1/3)
- `/teams.html`: list-first team management with detail editor, multi-leader membership, and user autocomplete
- `/admin.html`: pending account approvals (admin-only)
- `/profile.html`: account, preferences, security and session management modules

UI behavior:

- The only dropdown mode switch is source mode (`Patient`, `Mosquitoes`, `Microorganisms`, `Environmental`, `Other`).
- `CTMA LIMS` logo click returns to dashboard, so dashboard is removed from the main nav menu.
- Profile actions are grouped under a profile dropdown menu (Account, Preferences, Security, Sessions, Sign out).
- Per-mode source forms and table columns adapt to each source structure.
- Main navigation is always visible in the top bar (no hidden hamburger flow).
- When mode is changed, source and sample pages adapt to that mode.
- Sample creation only proposes sources from the currently active mode.

## Restart (stop previous + run new)

```bash
npm run run:fresh
```

This kills any process already listening on port `3000` (or on `$PORT` if set), then starts the server again.

## Data File

By default:

- SQLite DB path: `data/lims.db`

Override via environment variable:

```bash
DB_PATH=/custom/path/lims.db npm start
```

Optional CORS hardening (recommended in production):

```bash
CORS_ORIGIN=https://your-trusted-app.example npm start
```

## Main API Endpoints

### Auth

- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `POST /api/auth/logout-all`
- `GET /api/auth/me`
- `PATCH /api/auth/me`
- `POST /api/auth/change-password`
- `GET /api/auth/tokens`
- `POST /api/auth/tokens` (session-auth only, requires `currentPassword`)
- `DELETE /api/auth/tokens/:id`
- `POST /api/auth/tokens/:id/revoke` (compatibility alias)

### Admin

- `GET /api/admin/users/pending`
- `PATCH /api/admin/users/:id/approve`
- `PATCH /api/admin/users/:id/reject`

### Teams

- `POST /api/teams`
- `GET /api/teams`
- `GET /api/teams/:id`
- `PATCH /api/teams/:id`
- `DELETE /api/teams/:id` (admin/manager, blocked if linked samples/experiments exist)
- `GET /api/users/search` (admin-only team-creation autocomplete)
- `GET /api/teams/:id/member-candidates` (team manager/lead autocomplete)
- `POST /api/teams/:id/members`
- `PATCH /api/teams/:id/members/:userId`
- `DELETE /api/teams/:id/members/:userId`

### Waypoints (GeoData)

- `GET /api/waypoints`
- `POST /api/waypoints`
- `PATCH /api/waypoints/:id`
- `DELETE /api/waypoints/:id`

### Source Types and Sources

- `GET /api/source-types`
- `POST /api/source-types` (admin)
- `POST /api/sources`
- `PATCH /api/sources/:id`
- `POST /api/sources/:id/grants`
- `GET /api/sources`
- `GET /api/sources/:id`

### Samples, Experiments, Results

- `POST /api/sources/:id/subsamples`
- `GET /api/subsamples`
- `POST /api/sources/:id/samples`
- `GET /api/samples`
- `POST /api/samples`
- `PATCH /api/samples/:id`
- `POST /api/experiment-templates`
- `GET /api/experiment-templates`
- `PATCH /api/experiment-templates/:id`
- `DELETE /api/experiment-templates/:id`
- `POST /api/experiments`
- `PATCH /api/experiments/:id`
- `GET /api/experiments`
- `GET /api/experiments/:id/assignments`
- `POST /api/subsamples/:id/experiments`
- `POST /api/samples/:id/experiments`
- `PATCH /api/subsample-experiments/:id`
- `POST /api/subsample-experiments/:id/results`
- `GET /api/subsample-experiments/:id/results`

Note: `/api/subsamples` endpoints are kept as backward-compatible aliases for existing data and experiment links.

## API Security Model

- All API endpoints enforce the same RBAC and ACL checks as the web app.
- Authentication supports:
  - Session bearer tokens from `POST /api/auth/login` (default, short-lived).
  - Personal API tokens (`lims_pat_...`) for external integrations.
- API tokens are stored as SHA-256 hashes in DB (raw token is shown once at creation).
- API token creation requires:
  - an authenticated session (not another API token),
  - `currentPassword` verification,
  - explicit expiry (`expiresInDays`, max 365).
- Revocation is immediate; revoked or expired tokens are denied.
- `POST /api/auth/logout-all` can revoke all sessions, and can also revoke API tokens with:
  - `{ "includeApiTokens": true }`

## External API Examples (curl)

Set base URL:

```bash
BASE_URL="http://localhost:3000"
```

1. Login and capture session token

```bash
SESSION_TOKEN=$(curl -sS -X POST "$BASE_URL/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin"}' | jq -r '.token')
echo "$SESSION_TOKEN"
```

2. Create a personal API token for integration

```bash
curl -sS -X POST "$BASE_URL/api/auth/tokens" \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "External Connector",
    "currentPassword": "admin",
    "expiresInDays": 90
  }'
```

3. Use API token to read sources

```bash
API_TOKEN="<paste_token_from_previous_response>"
curl -sS "$BASE_URL/api/sources" \
  -H "Authorization: Bearer $API_TOKEN"
```

4. Create a mosquito source linked to waypoint

```bash
curl -sS -X POST "$BASE_URL/api/sources" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "sourceTypeCode": "MOSQ",
    "title": "External mosquito source",
    "waypointId": 1,
    "publicData": {
      "species": "Aedes aegypti",
      "life_stage": "Adult",
      "pool_size": 12,
      "collection_date": "2026-02-27"
    }
  }'
```

5. Update an existing source

```bash
curl -sS -X PATCH "$BASE_URL/api/sources/1" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Updated source title",
    "sourceTypeCode": "MOSQ",
    "waypointId": 2,
    "publicData": {
      "species": "Aedes aegypti",
      "life_stage": "Adult",
      "pool_size": 14,
      "collection_date": "2026-02-27"
    }
  }'
```

For `MICRO` sources, the old free-text `matrix` field is no longer part of the API. Use `publicData.matrix_source_id` instead. Source read endpoints now keep the raw linked ID in `publicData.matrix_source_id` and also expose a resolved summary in `linkedSources.matrix_source_id`.

6. Create template and experiment

```bash
TEMPLATE_ID=$(curl -sS -X POST "$BASE_URL/api/experiment-templates" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "sourceTypeCode": "MOSQ",
    "name": "External PCR Template",
    "description": "Template created via API",
    "definition": {
      "metrics": [
        { "name": "Ct Value", "type": "NUMBER", "unit": "Ct", "required": true },
        { "name": "Interpretation", "type": "TEXT", "unit": "", "required": false }
      ]
    }
  }' | jq -r '.template.id')

curl -sS -X POST "$BASE_URL/api/experiments" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"sourceTypeCode\": \"MOSQ\",
    \"teamId\": 1,
    \"templateId\": $TEMPLATE_ID,
    \"name\": \"External experiment run\",
    \"protocol\": \"API-created protocol\",
    \"status\": \"ACTIVE\"
  }"
```

7. List and revoke API tokens

```bash
curl -sS "$BASE_URL/api/auth/tokens" \
  -H "Authorization: Bearer $SESSION_TOKEN"

curl -sS -X DELETE "$BASE_URL/api/auth/tokens/<TOKEN_ID>" \
  -H "Authorization: Bearer $SESSION_TOKEN"
```

## Notes

- New accounts are `PENDING` until approved by an admin.
- Source public structured payloads are stored in `source_public_data`.
- Source-sensitive payloads are stored separately in `source_sensitive_data`.
- Confidential source IDs are exposed to downstream lab workers while sensitive source payload visibility is ACL-controlled.
- Seed examples are auto-created in an empty DB:
  - `SRC-PAT-001` (Patient)
  - `SRC-MOSQ-001` (Mosquitoes)
  - `SRC-MICRO-001` (Microorganisms)
  - `SRC-ENV-001` (Environmental)

## Figma Workflow

A full pixel-accurate UI implementation with the Figma MCP workflow is ready once you share a Figma frame URL or node ID.
