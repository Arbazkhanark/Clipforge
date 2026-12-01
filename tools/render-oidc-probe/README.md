# Disposable Render Background Worker OIDC probe

This standalone Docker worker validates Render-managed AWS OIDC at **runtime**. It does not import or start ClipForge, use the ClipForge database, touch S3, or require any application credentials. The process checks token-file readability and makes periodic STS `GetCallerIdentity` requests through AWS SDK v3 `fromTokenFile()`. It logs only pass/fail, the assumed-role name, and whether the token file's private in-memory fingerprint changed. It never prints the token, fingerprint, credentials, account ID, full ARN, environment, or raw exception.

Run it only as a disposable Render **Background Worker** in a non-ClipForge test environment. Leave it running for at least 75 minutes to pass the default one-hour STS web-identity session boundary and observe token-file rotation. A successful call after that boundary, together with `tokenRotation=observed`, validates both refreshed token availability and SDK credential refresh. If no rotation is observed, continue the test longer and investigate; do not infer rotation from initial success alone.

## Render service configuration (operator action; not performed here)

1. Create a separate Git-backed service and select **Background Worker** (not Workflow, Web Service, or an existing ClipForge service).
2. Set **Root Directory** to `tools/render-oidc-probe`. Render then uses this directory as the Docker build context. Keep its branch/service isolated from production deployment automation.
3. Use the directory's `Dockerfile`; leave the Docker Command override empty so the Docker `CMD` runs `worker.mjs`.
4. Use a disposable service name and the smallest suitable paid instance. OIDC requires a Render Pro workspace or higher.
5. Add only these variables:

   - `AWS_ROLE_ARN`: ARN of the new disposable test role described below.
   - `AWS_REGION`: `ap-southeast-2` (only selects the regional STS endpoint for this probe).
   - `OIDC_PROBE_INTERVAL_SECONDS`: `300` (optional; allowed range is 60–1800).

   Do **not** add `AWS_WEB_IDENTITY_TOKEN_FILE`; Render injects it when `AWS_ROLE_ARN` is configured. Do not add database, S3, ClipForge, or static AWS credential variables. The worker exits on startup if token-file/role/region configuration is missing or any static/alternate credential source is present.
6. Deploy only after independently reviewing the test account, trust relationship, and service subject. Observe safe log lines. Keep the worker running beyond one hour, then confirm a later check passes and reports `tokenRotation=observed`. Stop/delete the disposable service after validation.

Render's current OIDC documentation says that configuring `AWS_ROLE_ARN` makes Render set `AWS_WEB_IDENTITY_TOKEN_FILE`. Render's OIDC engineering article describes a read-only token-file mount inside the service container and periodic file updates. Dockerfile OIDC is unavailable during **build time**; this probe requires OIDC only at runtime. OIDC does not provide credentials to pull a private ECR image, which this Dockerfile does not use.

## AWS test role (operator action; not performed here)

Use a sandbox AWS account and a newly created test-only IAM role. Do not reuse a ClipForge role, user, access key, or session credential. Register the Render OIDC issuer for the test workspace in that account if needed. Render documents the issuer as `oidc.render.com/<WORKSPACE_ID>` with audience `sts.amazonaws.com`.

The role needs **no permissions policy** for this test: AWS documents that `sts:GetCallerIdentity` requires no permission. Its trust policy should allow only web identity from the Render workspace, the AWS audience, and this one disposable service subject. Substitute the four placeholders using values obtained independently from the test AWS account and Render service settings; do not use wildcards for `sub`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<TEST_ACCOUNT_ID>:oidc-provider/oidc.render.com/<WORKSPACE_ID>"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "oidc.render.com/<WORKSPACE_ID>:aud": "sts.amazonaws.com",
          "oidc.render.com/<WORKSPACE_ID>:sub": "workspace:<WORKSPACE_ID>:environment:<ENVIRONMENT_ID>:service:<SERVICE_ID>"
        }
      }
    }
  ]
}
```

No S3 permissions, database network path, or production trust is needed. AWS's default `AssumeRoleWithWebIdentity` session is one hour; this worker intentionally stays alive to exercise refresh after that interval.

## Cleanup after the approved test

Stop and delete only the disposable Render Background Worker. In the sandbox AWS account, remove only the test role and the OIDC provider if that provider was created solely for this probe. Do not remove a provider shared by any other test service. Confirm no ClipForge service or role was selected before applying cleanup.
