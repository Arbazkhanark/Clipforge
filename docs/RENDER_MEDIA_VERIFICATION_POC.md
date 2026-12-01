# Render media verification workflow POC

This proof of concept registers one Render Workflow task, `media-verification`. Its only task argument is an opaque `ProcessingJob` ID. It passes that exact ID to the existing media verification processor, whose PostgreSQL repository claim performs the existing lease and fencing checks. It does not poll for other jobs.

## Staging-only configuration

Configure a separate staging Workflow service and use `docker/render-workflow.Dockerfile` (repository root as build context). Render's Docker workflow setup requires a Start Command even when the image defines `CMD`; use the command below. The image defaults to the existing production deployment mode, so the task fails closed until staging explicitly overrides it.

Required environment variable names:

- `NODE_ENV=production`
- `CLIPFORGE_DEPLOYMENT_ENV=staging`
- `CLIPFORGE_MEDIA_VERIFICATION_WORKFLOW_ENABLED=true`
- `DATABASE_URL`
- `CLIPFORGE_EXPECTED_DATABASE_HOST`
- `CLIPFORGE_EXPECTED_DATABASE_NAME`
- `CLIPFORGE_EXPECTED_DATABASE_PORT`
- `CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_HOST`
- `CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_NAME`
- `CLIPFORGE_MEDIA_VERIFICATION_EXPECTED_DATABASE_PORT`
- `CLIPFORGE_STORAGE_PROVIDER=s3`
- `CLIPFORGE_S3_STAGING_BUCKET`
- `CLIPFORGE_S3_REGION`
- `CLIPFORGE_AWS_CREDENTIAL_MODE=render_oidc`
- `AWS_ROLE_ARN`
- `CLIPFORGE_EXPECTED_AWS_ROLE_ARN` (independently approved staging role ARN)
- `AWS_WEB_IDENTITY_TOKEN_FILE` (Render-managed; do not set manually)

Use the staging database identity pins that are independently approved for staging; do not copy production pins. The database URL username is code-pinned to `clipforge_staging_worker`, a dedicated non-production role with only the application privileges required for media-verification claim, heartbeat, completion, and failure methods.

The code uses the AWS SDK web-identity token-file provider and refreshes cached STS credentials five minutes before expiration. Static `CLIPFORGE_S3_*` and standard AWS access-key/profile/container credential variables are rejected for this workflow. Scope the role to `s3:GetObject` on staging media and thumbnail prefixes only. `HeadObject` is authorized by `s3:GetObject`; do not grant bucket listing, object writes, deletes, or access to production buckets. No AWS credential, Render API token, publishing secret, or billing credential is baked into the image.

**Staging blocker:** Render's public OIDC documentation describes Render services but does not explicitly confirm token-file injection for Workflow task instances. Do not deploy until Render confirms Workflow support and a staging-only trust policy is independently reviewed. Until then there is no verified way in this POC to guarantee refreshable credentials for a Workflow task; fixed STS environment credentials are intentionally refused.

The task additionally requires the configured runtime to resolve to database mode, staging S3 storage, and an available `ffprobe`. Runtime failures are not logged with IDs or raw errors. Job processing outcomes are recorded through the existing repository methods.

Render-level automatic retries are disabled for this task so the existing database retry/backoff policy remains authoritative. A duplicate delivery can still happen, but the explicit-ID PostgreSQL claim, lease token, and fencing logic allow only one current owner to process the job.

## Render configuration

- Language: Docker
- Dockerfile Path: `docker/render-workflow.Dockerfile`
- Build context: repository root
- Start Command: `node --import tsx scripts/render-media-verification-workflow.ts`

This is configuration documentation only. It does not create or deploy a Render service, add a dispatcher, or change existing workers.
