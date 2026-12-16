# Campaign API keys

Per-person API keys let a script or an agent prepare Instagram campaigns
(`Automation` rows) without a browser session. They exist for the
communication team's Fleet seats (Claude Code / Command Code on their Macs),
under the read/report posture of those seats: a key prepares drafts, a human
activates them.

Read `docs/automation-playbook.md` first: every campaign a key creates follows
the same house style (private DM yes, public reply never).

## What a key can and can not do

| Call | With a key |
|---|---|
| `GET /api/automations` | Allowed: campaigns of the key's workspace. |
| `GET /api/instagram/accounts` | Allowed: account ids needed to create a campaign. |
| `POST /api/automations` | Allowed. The campaign is **always created inactive** (`isActive=false`, `lifecycle=PLANNED`), whatever the body says. `publicReplyEnabled: true` is refused (403). |
| `PATCH /api/automations?id=` | Allowed on an **inactive** campaign only. Activation (`isActive: true`), any edit of an active campaign and `publicReplyEnabled: true` are refused (403). |
| `DELETE /api/automations?id=` | Refused (403). Deleting is a dashboard action. |
| `/api/automations/import`, every other route | Not accepted: session only. |
| `/api/campaign-keys` | Never with a key: keys are managed from a signed-in session. |

Activation stays one human click in the dashboard. A key never sends a DM by
itself: an inactive campaign does nothing until someone activates it.

A request that carries an `Authorization` header is a key request. It is never
served through the browser session, even if a cookie is present, so a wrong
key fails with 401 instead of falling back to someone's session.

## Security model

- Token format `orc_<43 base64url chars>` (32 random bytes). Only its SHA-256
  is stored (`CampaignApiKey.keyHash`); the clear token is shown once.
- One key belongs to one person in one workspace. Every request re-checks the
  `WorkspaceMember` row: a person demoted below EDITOR or removed from the
  workspace loses the key's use immediately.
- Keys expire (default 180 days, at most 366) and are revoked, never deleted.
- At most 3 active keys per person and workspace.
- Rate limit: 60 requests per key per minute (429).
- Audit: every key request, allowed or denied, writes one
  `CampaignApiKeyAudit` row (key, workspace, method, path, campaign id,
  outcome, reason).

## Kill switch

`CAMPAIGN_API_KEYS_ENABLED` must be exactly `1` in the production
environment file of `/opt/openreply` (see `deploy/openreply.env.example`).
Any other value rejects every key request with 503 and refuses to mint.
To turn it off, set the variable to `0` and recreate the web service:
`docker compose -f compose.production.yml up -d web`.

## Minting and revoking

From a signed-in session (EDITOR or above):

- `POST /api/campaign-keys` with `{"name": "...", "ttlDays": 180}` returns the
  token once (`Cache-Control: no-store`).
- `GET /api/campaign-keys` lists your keys (ADMIN and OWNER see the workspace's).
- `DELETE /api/campaign-keys?id=<keyId>` revokes your key (ADMIN and OWNER may
  revoke any key of the workspace).

Server side, for delivery to a Fleet seat (the person must have signed in to
OpenReply once and be EDITOR or above in exactly one workspace, or pass
`--workspace`):

```bash
umask 077
ssh yoyaku-automation 'cd /opt/openreply && docker compose -f compose.production.yml exec -T worker \
  npx tsx scripts/mint-campaign-api-key.ts --email <member> --name "fleet <seat>" --out -' \
  > <private-file>
```

The token goes to stdout only with `--out -`; the summary goes to stderr.
Never paste a token into a chat, an issue or a log; deliver it through the
Fleet credential rail. Revoke with `--revoke <keyId>`.

## Example

```bash
curl -s https://openreply.yoyaku.fr/api/instagram/accounts \
  -H "Authorization: Bearer $OPENREPLY_API_KEY"

curl -s -X POST https://openreply.yoyaku.fr/api/automations \
  -H "Authorization: Bearer $OPENREPLY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"ABC001 release","instagramAccountId":"<id>","triggerType":"COMMENT",
       "pendingNextReel":true,"catnoTag":"ABC001","matchAnyWord":true,
       "openingDmEnabled":true,"openingDmMessage":"...","openingDmButtonLabel":"Yes",
       "dmMessage":"...","trackedDestinationUrl":"https://yoyaku.io/..."}'
```

Code: `lib/campaign-api-keys.ts`, `app/api/automations/route.ts`,
`app/api/campaign-keys/route.ts`, `scripts/mint-campaign-api-key.ts`; tests in
`__tests__/campaign-api-keys.test.ts`.
