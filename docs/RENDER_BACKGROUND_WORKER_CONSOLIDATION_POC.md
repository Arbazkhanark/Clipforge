# Render Background Worker consolidation POC

This isolated launcher combines the existing durable media import, media verification, edited-media replacement, media cleanup, and render job processors in one Render Background Worker process. It reuses each processor and its PostgreSQL claim/lease/token-fencing behavior; it does not add a queue, alter job records, or change job retry policy.

## Isolation and startup

The launcher exits successfully unless `CLIPFORGE_RENDER_CONSOLIDATED_WORKER_ENABLED=true`. When enabled, it requires `CLIPFORGE_DEPLOYMENT_ENV=staging`, `NODE_ENV=production`, the existing pinned database identity guard, private staging S3 storage, `ffprobe`, and the existing `render_oidc` AWS credential mode. It rejects static AWS credentials and alternate credential-provider configuration. No production target or secret is embedded in the image.

The Docker target is `worker-render-consolidated` and the command is `npm run worker:render:consolidated`. Use the existing root Docker build context and select that target. The target includes FFmpeg/FFprobe and runs as the non-root `node` user. The base image's production deployment default is unchanged; staging must be an explicit runtime override.

## Scheduling and shutdown

Queue lanes are visited in a rotating order. Only the Render lane is detached while its durable job is processing, allowing the other queues to continue polling during a long FFmpeg render. There is at most one render process in flight per worker process. Other lanes remain serial within that process. On SIGTERM/SIGINT, the scheduler stops claiming new jobs, drains the current lane and active render, then disposes the shared runtime. If drain exceeds the existing four-minute shutdown window, it exits without disposing resources still used by a render; the database lease remains the recovery mechanism.

## Resource boundary and remaining verification

This code bounds render concurrency to one job per process. Render's existing persisted claim logic still applies per owner and supports multiple workers; therefore the staging Render service must be configured as a single instance for this POC. This code cannot impose a memory ceiling on one FFmpeg invocation, and it has not been benchmarked against Render's selected memory size. Measure representative peak RSS and disk use before raising the instance count or treating the target as production-ready. FFprobe work may overlap one active render, so the selected staging instance must also allow that combined footprint.

Instagram publishing remains on its separately guarded worker because it can perform externally visible publication. Subscription continuation remains a separate one-shot billing task and is not included. Existing ECS launchers and services are untouched.

No Render service, database, AWS role, Vercel application, ECS service, or production configuration is created or changed by this source POC.
