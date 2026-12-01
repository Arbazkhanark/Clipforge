import { createHash } from "node:crypto";
import { access, constants, readFile, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { fromTokenFile } from "@aws-sdk/credential-provider-web-identity";

const SAFE_FAILURE = "OIDC probe check failed; inspect service configuration without printing credentials.";

function requiredRoleName(roleArn) {
  const match = /^arn:[^:]+:iam::[0-9]{12}:role\/.+$/.exec(roleArn ?? "");
  if (!match) throw new Error(SAFE_FAILURE);
  const name = roleArn.slice(roleArn.lastIndexOf("/") + 1);
  if (!/^[A-Za-z0-9+=,.@_-]{1,64}$/.test(name)) throw new Error(SAFE_FAILURE);
  return name;
}

function intervalMs() {
  const raw = process.env.OIDC_PROBE_INTERVAL_SECONDS ?? "300";
  if (!/^[1-9][0-9]{0,4}$/.test(raw)) throw new Error(SAFE_FAILURE);
  const seconds = Number(raw);
  if (seconds < 60 || seconds > 1800) throw new Error(SAFE_FAILURE);
  return seconds * 1000;
}

async function tokenFingerprint(tokenPath) {
  await access(tokenPath, constants.R_OK);
  const info = await stat(tokenPath);
  if (!info.isFile() || info.size === 0) throw new Error(SAFE_FAILURE);
  const token = await readFile(tokenPath, "ascii");
  if (!token.trim()) throw new Error(SAFE_FAILURE);
  return createHash("sha256").update(token).digest("hex");
}

function assertConfiguration() {
  if (process.env.AWS_ACCESS_KEY_ID || process.env.AWS_SECRET_ACCESS_KEY || process.env.AWS_SESSION_TOKEN ||
      process.env.AWS_PROFILE || process.env.AWS_SHARED_CREDENTIALS_FILE ||
      process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI || process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) {
    throw new Error(SAFE_FAILURE);
  }
  const roleArn = process.env.AWS_ROLE_ARN;
  const tokenPath = process.env.AWS_WEB_IDENTITY_TOKEN_FILE;
  const region = process.env.AWS_REGION;
  if (!roleArn || !tokenPath || !region || !/^[a-z0-9-]+$/.test(region)) throw new Error(SAFE_FAILURE);
  return { roleName: requiredRoleName(roleArn), tokenPath, region, interval: intervalMs() };
}

async function main() {
  const { roleName, tokenPath, region, interval } = assertConfiguration();
  let previousFingerprint = await tokenFingerprint(tokenPath);
  let rotationEverObserved = false;
  const startedAt = Date.now();
  process.stdout.write("OIDC probe configuration passed; token file is readable.\n");

  const client = new STSClient({ region, credentials: fromTokenFile() });
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const identity = await client.send(new GetCallerIdentityCommand({}));
      const arn = identity.Arn ?? "";
      const match = /:assumed-role\/([^/]+)\/[^/]+$/.exec(arn);
      if (!match || match[1] !== roleName) throw new Error(SAFE_FAILURE);

      const currentFingerprint = await tokenFingerprint(tokenPath);
      const rotationObserved = currentFingerprint !== previousFingerprint;
      rotationEverObserved ||= rotationObserved;
      previousFingerprint = currentFingerprint;
      const sessionBoundaryPassed = Date.now() - startedAt >= 65 * 60 * 1000;
      const refreshValidation = sessionBoundaryPassed && rotationEverObserved ? "pass" : "pending";
      process.stdout.write(`OIDC probe check ${attempt}: pass; assumedRole=${roleName}; tokenRotation=${rotationEverObserved ? "observed" : "not-yet-observed"}; longRunRefresh=${refreshValidation}.\n`);
    } catch {
      process.stderr.write(`OIDC probe check ${attempt}: fail; ${SAFE_FAILURE}\n`);
    }
    await delay(interval);
  }
}

main().catch(() => {
  process.stderr.write(`${SAFE_FAILURE}\n`);
  process.exitCode = 1;
});
