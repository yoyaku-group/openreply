<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# YOYAKU automation rules

Before creating, generating or editing any `Automation` (dashboard, SQL, CSV
import, cron), read `docs/automation-playbook.md`. House style: the private DM
is sent, a public reply under the comment never is (`publicReplyEnabled=false`).
To prepare a comment-to-DM campaign from a shop product (URL or SKU), use the
campaign assistant — see `docs/campaign-assistant.md`.

Scripts and agents prepare campaigns with a per-person campaign API key: drafts
only, created inactive, never activated or deleted by a key, every call audited.
See `docs/api-keys-campaigns.md`.
