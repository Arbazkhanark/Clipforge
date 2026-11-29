import { test } from "node:test";
import assert from "node:assert/strict";
import { createCollection, deleteCollection, replaceCollectionMedia, setCollectionArchived, updateCollection, updateCollectionItemSettings, updateCollectionSharedSettings } from "../src/server/handlers/collections.ts";
import { createCollectionShareLink, createGrant } from "../src/server/handlers/sharing.ts";
import { AppError } from "../src/server/errors.ts";
import { MemoryRepository } from "../src/server/memory-repository.ts";
import type { RequestContext } from "../src/server/context.ts";
import { makeMedia } from "./helpers.ts";
import { getCollectionDetail, getCollectionsOverview } from "../src/server/queries.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { CollectionDetailView, CollectionsOverviewView } from "../src/components/CollectionViews.tsx";
import { DEFAULT_EDITING_SETTINGS } from "../src/lib/domain/editing-settings.ts";
import { toRenderSettings } from "../src/lib/domain/editing-settings.ts";
import { hashExportSettings } from "../src/lib/render/render-limits.ts";
import { getPlan, type PlanId } from "../src/lib/billing/catalog.ts";
import { FakePrismaClient } from "./helpers/fake-prisma.ts";
import { PrismaRepository } from "../src/server/prisma/prisma-repository.ts";

function context(repo: MemoryRepository, userId: string): RequestContext {
  let n = 0;
  return { userId, now: new Date("2026-11-06T12:00:00Z"), repo, newId: () => `col-${++n}`, config: { coverSupport: "unknown" } };
}

test("collection writes use the signed-in user and hide someone else's collection", async () => {
  const repo = new MemoryRepository();
  await repo.addMediaIfStorageWithin(makeMedia({ id: "mine", ownerId: "ann", title: "Mine" }), { storageKey: "k/mine", thumbnailKey: null }, 1000);
  await repo.addMediaIfStorageWithin(makeMedia({ id: "theirs", ownerId: "bob", title: "Theirs" }), { storageKey: "k/theirs", thumbnailKey: null }, 1000);
  const ann = context(repo, "ann");
  const created = await createCollection(ann, { name: "Campaign", description: "Notes", visibility: "private", mediaIds: ["mine"] });
  assert.equal(created.collectionId, "col-1");
  assert.equal((await repo.getCollection("col-1"))?.ownerId, "ann");
  assert.deepEqual([(await repo.getCollection("col-1"))?.captionMode, (await repo.getCollection("col-1"))?.coverMode, (await repo.getCollection("col-1"))?.items?.[0]?.captionText, (await repo.getCollection("col-1"))?.items?.[0]?.coverMediaId], ["individual", "individual", "", null]);
  await assert.rejects(() => createCollection(ann, { name: "Nope", visibility: "private", mediaIds: ["theirs"] }), (error: unknown) => error instanceof AppError && error.status === 404);
  await assert.rejects(() => updateCollection(context(repo, "bob"), { collectionId: "col-1", name: "Stolen", visibility: "public_view", archived: false }), (error: unknown) => error instanceof AppError && error.status === 404);
  assert.equal((await repo.getCollection("col-1"))?.name, "Campaign");
  await updateCollection(ann, { collectionId: "col-1", name: "Renamed", description: "", visibility: "link", archived: true });
  const renamed = await repo.getCollection("col-1");
  assert.equal(renamed?.name, "Renamed");
  assert.equal(renamed?.archived, false);
  assert.equal(renamed?.visibility, "link");
  await assert.rejects(() => setCollectionArchived(ann, { collectionId: "col-1", archived: true, confirm: false }), (error: unknown) => error instanceof AppError && error.status === 422);
  assert.equal((await repo.getCollection("col-1"))?.archived, false);
  await setCollectionArchived(ann, { collectionId: "col-1", archived: true, confirm: true });
  assert.equal((await repo.getCollection("col-1"))?.archived, true);
  await replaceCollectionMedia(ann, { collectionId: "col-1", mediaIds: [] });
  assert.deepEqual((await repo.getCollection("col-1"))?.mediaIds, []);
  assert.equal((await repo.getMedia("mine"))?.title, "Mine");
  await assert.rejects(() => replaceCollectionMedia(ann, { collectionId: "col-1", mediaIds: ["mine", "mine"] }), (error: unknown) => error instanceof AppError && error.status === 422);
  assert.deepEqual((await repo.getCollection("col-1"))?.mediaIds, []);
  const second = await createCollection(ann, { name: "Other", visibility: "private", mediaIds: ["mine"] });
  await replaceCollectionMedia(ann, { collectionId: "col-1", mediaIds: ["mine"] });
  await assert.rejects(() => deleteCollection(context(repo, "bob"), { collectionId: "col-1", confirm: true }), (error: unknown) => error instanceof AppError && error.status === 404);
  await assert.rejects(() => deleteCollection(ann, { collectionId: "col-1", confirm: false }), (error: unknown) => error instanceof AppError && error.status === 422);
  await deleteCollection(ann, { collectionId: "col-1", confirm: true });
  assert.equal(await repo.getCollection("col-1"), null);
  assert.deepEqual((await repo.getCollection(second.collectionId))?.mediaIds, ["mine"]);
  assert.equal((await repo.getMedia("mine"))?.status, "active");
});

test("collection item captions and covers remain independent while shared defaults are applied and switched", async () => {
  const repo = new MemoryRepository();
  for (const [id, kind] of [["video-a", "video"], ["video-b", "video"], ["cover-a", "image"], ["cover-b", "image"]] as const) {
    await repo.addMediaIfStorageWithin(makeMedia({ id, ownerId: "ann", kind }), { storageKey: `k/${id}`, thumbnailKey: null }, 10_000);
  }
  const ann = context(repo, "ann");
  const created = await createCollection(ann, { name: "Launch", visibility: "private", mediaIds: ["video-a", "video-b"], itemSettings: [
    { mediaAssetId: "video-a", captionText: "Caption A", coverMediaId: "cover-a" },
    { mediaAssetId: "video-b", captionText: "Caption B", coverMediaId: "cover-b" },
  ] });
  const initial = await repo.getCollection(created.collectionId);
  assert.deepEqual(initial?.items?.map((item) => [item.mediaAssetId, item.captionText, item.coverMediaId]), [["video-a", "Caption A", "cover-a"], ["video-b", "Caption B", "cover-b"]]);

  await assert.rejects(() => updateCollectionSharedSettings(ann, { collectionId: created.collectionId, expectedVersion: 1, captionMode: "shared", sharedCaptionText: "Same caption", coverMode: "shared", sharedCoverMediaId: "cover-a", confirmSharedSettings: false }), (error: unknown) => error instanceof AppError && error.status === 422);
  const sharedWrites = await Promise.allSettled([
    updateCollectionSharedSettings(ann, { collectionId: created.collectionId, expectedVersion: 1, captionMode: "shared", sharedCaptionText: "Same caption", coverMode: "shared", sharedCoverMediaId: "cover-a", confirmSharedSettings: true }),
    updateCollectionSharedSettings(ann, { collectionId: created.collectionId, expectedVersion: 1, captionMode: "shared", sharedCaptionText: "Racing caption", coverMode: "shared", sharedCoverMediaId: "cover-b", confirmSharedSettings: true }),
  ]);
  assert.equal(sharedWrites.filter((result) => result.status === "fulfilled").length, 1, "only one bulk write may win the collection version");
  assert.equal(sharedWrites.filter((result) => result.status === "rejected").length, 1);
  const bulk = sharedWrites.find((result): result is PromiseFulfilledResult<{ collectionId: string; affected: number }> => result.status === "fulfilled")!.value;
  assert.equal(bulk.affected, 2);
  const shared = await repo.getCollection(created.collectionId);
  assert.equal(shared?.captionMode, "shared"); assert.ok(["Same caption", "Racing caption"].includes(shared?.sharedCaptionText ?? ""));
  assert.equal(shared?.coverMode, "shared"); assert.ok(["cover-a", "cover-b"].includes(shared?.sharedCoverMediaId ?? ""));
  assert.deepEqual(shared?.items?.map((item) => [item.captionText, item.coverMediaId]), [["Caption A", "cover-a"], ["Caption B", "cover-b"]], "shared defaults must not overwrite individual values");

  const savedSharedCaption = shared?.sharedCaptionText;
  const savedSharedCover = shared?.sharedCoverMediaId;
  await updateCollectionSharedSettings(ann, { collectionId: created.collectionId, expectedVersion: 2, captionMode: "individual", sharedCaptionText: "unconfirmed dormant change", coverMode: "individual", sharedCoverMediaId: "unselected-cover", confirmSharedSettings: false });
  const individual = await repo.getCollection(created.collectionId);
  assert.equal(individual?.captionMode, "individual"); assert.equal(individual?.coverMode, "individual");
  assert.equal(individual?.sharedCaptionText, savedSharedCaption); assert.equal(individual?.sharedCoverMediaId, savedSharedCover, "inactive values are preserved without accepting unconfirmed hidden-field changes");
  assert.deepEqual(individual?.items?.map((item) => [item.captionText, item.coverMediaId]), [["Caption A", "cover-a"], ["Caption B", "cover-b"]]);
  assert.ok(repo.audit.some((entry) => entry.action === "collection.shared_settings_applied" && (entry.metadata as Record<string, unknown>)?.["affected"] === 2));
});

test("collection settings validate image ownership and reject stale concurrent item updates", async () => {
  const repo = new MemoryRepository();
  for (const [id, ownerId, kind] of [["video", "ann", "video"], ["owned-image", "ann", "image"], ["other-image", "bob", "image"]] as const) await repo.addMediaIfStorageWithin(makeMedia({ id, ownerId, kind }), { storageKey: `k/${id}`, thumbnailKey: null }, 10_000);
  const ann = context(repo, "ann");
  const { collectionId } = await createCollection(ann, { name: "One", visibility: "private", mediaIds: ["video"] });
  await assert.rejects(() => updateCollectionItemSettings(ann, { collectionId, mediaAssetId: "video", captionText: "No", coverMediaId: "other-image", expectedVersion: 1 }), (error: unknown) => error instanceof AppError && error.status === 422);
  await assert.rejects(() => updateCollectionItemSettings(ann, { collectionId, mediaAssetId: "video", captionText: "No", coverMediaId: "video", expectedVersion: 1 }), (error: unknown) => error instanceof AppError && error.status === 422);
  const concurrent = await Promise.allSettled([
    updateCollectionItemSettings(ann, { collectionId, mediaAssetId: "video", captionText: "First", coverMediaId: "owned-image", expectedVersion: 1 }),
    updateCollectionItemSettings(ann, { collectionId, mediaAssetId: "video", captionText: "Second", coverMediaId: "owned-image", expectedVersion: 1 }),
  ]);
  assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(concurrent.filter((result) => result.status === "rejected" && result.reason instanceof AppError && result.reason.status === 409).length, 1);
  assert.ok(["First", "Second"].includes((await repo.getCollection(collectionId))?.items?.[0]?.captionText ?? ""));
  assert.deepEqual((await repo.getCollection(collectionId))?.items?.map((item) => [item.coverMediaId, item.version]), [["owned-image", 2]]);
});

test("collection membership edits preserve retained item settings and default newly added videos", async () => {
  const repo = new MemoryRepository();
  for (const id of ["video-a", "video-b", "video-c", "cover"]) await repo.addMediaIfStorageWithin(makeMedia({ id, ownerId: "ann", title: id === "video-a" ? "Original title" : id, kind: id === "cover" ? "image" : "video" }), { storageKey: `k/${id}`, thumbnailKey: null }, 10_000);
  const ann = context(repo, "ann");
  const { collectionId } = await createCollection(ann, { name: "Preserve settings", visibility: "private", mediaIds: ["video-a", "video-b"], itemSettings: [
    { mediaAssetId: "video-a", captionText: "Keep this", coverMediaId: "cover" },
    { mediaAssetId: "video-b", captionText: "Remove this", coverMediaId: null },
  ] });
  const beforeVersion = (await repo.getCollection(collectionId))?.settingsVersion;
  await replaceCollectionMedia(ann, { collectionId, mediaIds: ["video-a", "video-c"] });
  const updated = await repo.getCollection(collectionId);
  assert.deepEqual(updated?.items?.map((item) => [item.mediaAssetId, item.captionText, item.coverMediaId, item.version]), [
    ["video-a", "Keep this", "cover", 1],
    ["video-c", "", null, 1],
  ]);
  assert.equal(updated?.settingsVersion, (beforeVersion ?? 1) + 1);
  assert.equal((await repo.getMedia("video-a"))?.title, "Original title", "collection edits do not mutate original media metadata");
});

test("collection owner sees safe sharing-management data; a recipient does not receive the management DTO", async () => {
  const repo = new MemoryRepository();
  repo.plans.set("owner", "pro");
  const owner = context(repo, "owner");
  await repo.createCollection({ id: "shared", ownerId: "owner", name: "Shared", visibility: "link", archived: false, mediaIds: [], createdAt: owner.now });
  await repo.upsertGrant({ collectionId: "shared", granteeId: "recipient", capabilities: ["view", "use_in_cycle"], status: "active", expiresAt: null, grantedById: "owner" });
  await createCollectionShareLink(owner, { collectionId: "shared", capabilities: ["view", "import_copy"], expiresAt: new Date("2026-12-01T12:00:00Z").toISOString() });

  const ownerDetail = await getCollectionDetail(owner, "shared");
  assert.deepEqual(ownerDetail.sharingManagement?.grants, [{ granteeId: "recipient", capabilities: ["view", "use_in_cycle"], status: "active", expiresAt: null, grantedById: "owner" }]);
  assert.equal(ownerDetail.sharingManagement?.activeRecipients, 1);
  assert.equal(ownerDetail.sharingManagement?.recipientLimit, 25);
  assert.equal(ownerDetail.sharingManagement?.expiringGrants, true);
  assert.equal(ownerDetail.sharingManagement?.delegatedManagement, true);
  assert.equal(ownerDetail.shareLinks?.length, 1, "existing links remain visible to their owner");
  const ownerHtml = renderToStaticMarkup(CollectionDetailView({ detail: ownerDetail }));
  assert.match(ownerHtml, /People with collection access/);
  assert.match(ownerHtml, /USER ID<\/span><code>recipient<\/code>/);
  assert.doesNotMatch(ownerHtml, /Your current plan does not include collection sharing/);
  assert.match(ownerHtml, /Revoke access/);
  assert.match(ownerHtml, /Grant access to someone/);
  assert.match(ownerHtml, /Secure share links/);
  assert.match(ownerHtml, /Create one-time share link/);
  assert.match(ownerHtml, /Revoke link/);

  const recipientDetail = await getCollectionDetail(context(repo, "recipient"), "shared");
  assert.equal(recipientDetail.sharingManagement, undefined);
  assert.equal(JSON.stringify(recipientDetail).includes("sharingManagement"), false);
  assert.equal(JSON.stringify(recipientDetail).includes("granteeId"), false);
  assert.equal(renderToStaticMarkup(CollectionDetailView({ detail: recipientDetail })).includes("People with collection access"), false);
});

test("owner recipient search exposes only existing users and routes grants through internal IDs", async () => {
  const repo = new MemoryRepository();
  repo.plans.set("owner", "pro");
  repo.registerSyntheticUser("owner", "Collection Owner");
  repo.registerSyntheticUser("user-recipient-1", "Avery Recipient");
  repo.registerSyntheticUser("user-recipient-2", "Jordan Recipient");
  repo.registerSyntheticUser("other-user", "Unrelated");
  const owner = context(repo, "owner");
  await repo.createCollection({ id: "recipient-search", ownerId: "owner", name: "Find a user", visibility: "private", archived: false, mediaIds: [], createdAt: owner.now });

  const detail = await getCollectionDetail(owner, "recipient-search", { recipientSearch: "Recipient" });
  assert.deepEqual(detail.recipientCandidates, [
    { id: "user-recipient-1", name: "Avery Recipient" },
    { id: "user-recipient-2", name: "Jordan Recipient" },
  ]);
  assert.deepEqual(await repo.searchCollectionGrantRecipients({ collectionId: "recipient-search", actorId: "other-user", query: "Recipient", now: owner.now }), []);
  const markup = renderToStaticMarkup(CollectionDetailView({ detail }));
  assert.match(markup, /Find an existing ClipForge user/);
  assert.match(markup, /name="granteeId"/);
  assert.doesNotMatch(markup, /recipientEmail|type="email"/);
  assert.match(markup, /delegated manager/);

  const result = await createGrant(owner, { collectionId: "recipient-search", granteeId: "user-recipient-1", capabilities: ["view"] });
  assert.equal(result.granteeId, "user-recipient-1");
  assert.equal(repo.grants.some((grant) => grant.collectionId === "recipient-search" && grant.granteeId === "user-recipient-1"), true);
});

test("Shared with Me lists only valid grants with owner, date, expiry and permissions, then marks share notifications read", async () => {
  const repo = new MemoryRepository();
  repo.plans.set("owner", "pro");
  repo.registerSyntheticUser("owner", "Taylor Owner");
  repo.registerSyntheticUser("recipient", "Casey Recipient");
  const now = new Date("2026-11-06T12:00:00Z");
  for (const id of ["active-shared", "expired-shared", "revoked-shared"]) {
    await repo.createCollection({ id, ownerId: "owner", name: id, visibility: "private", archived: false, mediaIds: [], createdAt: now });
  }

  const expiry = new Date("2026-11-20T12:00:00Z");
  await createGrant(context(repo, "owner"), { collectionId: "active-shared", granteeId: "recipient", capabilities: ["view", "download"], expiresAt: expiry.toISOString() });
  await repo.upsertGrant({ collectionId: "expired-shared", granteeId: "recipient", capabilities: ["view"], status: "active", expiresAt: new Date(now.getTime() - 1000), grantedById: "owner" });
  await repo.upsertGrant({ collectionId: "revoked-shared", granteeId: "recipient", capabilities: ["view"], status: "revoked", expiresAt: null, grantedById: "owner" });

  const overview = await getCollectionsOverview(context(repo, "recipient"), { tab: "mine" });
  assert.equal(overview.sharedWithMe.length, 1);
  assert.equal(overview.sharedWithMe[0]?.id, "active-shared");
  assert.equal(overview.sharedWithMe[0]?.shareOwnerName, "Taylor Owner");
  assert.deepEqual(overview.sharedWithMe[0]?.capabilities, ["view", "download"]);
  assert.equal(overview.sharedWithMe[0]?.sharedAt?.getTime(), now.getTime());
  assert.equal(overview.sharedWithMe[0]?.shareExpiresAt?.getTime(), expiry.getTime());
  assert.equal(overview.unreadShareNotificationCount, 1);

  const viewed = await getCollectionsOverview(context(repo, "recipient"), { tab: "shared" });
  assert.equal(viewed.newlySharedNotificationCount, 1);
  assert.equal(viewed.unreadShareNotificationCount, 0);
  assert.equal(await repo.countUnreadCollectionShareNotifications("recipient"), 0);
  const sharedHtml = renderToStaticMarkup(CollectionsOverviewView(viewed));
  assert.match(sharedHtml, /Shared with you by Taylor Owner/);
  assert.match(sharedHtml, /Access expires/);
  assert.match(sharedHtml, /view, download/);
  assert.match(sharedHtml, /new collection was shared with you/i);
});

test("paid Pro and active admin-granted complimentary Pro owners get full collection sharing", async () => {
  for (const accessSource of ["paid", "complimentary"] as const) {
    const repo = new MemoryRepository();
    const ownerId = `pro-${accessSource}-owner`;
    const collectionId = `pro-${accessSource}-collection`;
    const owner = context(repo, ownerId);
    repo.setUserRole(ownerId, "user");

    if (accessSource === "paid") {
      repo.razorpaySubscriptions.set(`subscription-${ownerId}`, {
        userId: ownerId, planId: "pro", interval: "weekly", status: "active", lastEventAt: 1,
        currentPeriodEnd: new Date(owner.now.getTime() + 7 * 24 * 60 * 60 * 1000),
      });
    } else {
      repo.setUserRole("verified-admin", "admin");
      repo.setUserEmailVerified("verified-admin");
      const granted = await repo.grantComplimentaryAccess({
        id: `grant-${ownerId}`, userId: ownerId, planId: "pro", adminId: "verified-admin", note: "test fixture", now: owner.now,
      });
      assert.equal(granted.status, "created");
      assert.equal(granted.grant?.status, "ACTIVE");
      assert.equal(granted.grant?.planId, "pro");
    }

    await repo.createCollection({ id: collectionId, ownerId, name: "Pro sharing", visibility: "link", archived: false, mediaIds: [], createdAt: owner.now });
    const detail = await getCollectionDetail(owner, collectionId);
    assert.equal(detail.sharingManagement?.recipientLimit, 25, `${accessSource} Pro gets the Pro recipient limit`);
    assert.equal(detail.sharingManagement?.expiringGrants, true);
    assert.equal(detail.sharingManagement?.delegatedManagement, true);

    await createGrant(owner, {
      collectionId, granteeId: `recipient-${accessSource}`,
      capabilities: ["view", "use_in_cycle", "import_copy", "manage"],
      expiresAt: new Date(owner.now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const link = await createCollectionShareLink(owner, {
      collectionId, capabilities: ["view", "import_copy"],
      expiresAt: new Date(owner.now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    });
    assert.equal(link.collectionId, collectionId);

    const updated = await getCollectionDetail(owner, collectionId);
    assert.equal(updated.sharingManagement?.grants.length, 1);
    assert.equal(updated.shareLinks?.length, 1);
  }
});

test("collection-sharing diagnostic is gated, sanitized, and picks the highest approved active grant", async () => {
  const previousFlag = process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"];
  const previousCommit = process.env["VERCEL_GIT_COMMIT_SHA"];
  const originalInfo = console.info;
  const logs: string[] = [];
  try {
    process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"] = "true";
    process.env["VERCEL_GIT_COMMIT_SHA"] = "d5840f3";
    console.info = (message?: unknown) => { if (typeof message === "string") logs.push(message); };

    const db = new FakePrismaClient();
    await db.complimentaryAccessGrant.create({ data: { id: "diagnostic-pro-id", userId: "diagnostic-owner-id", planId: "pro", status: "ACTIVE" } });
    await db.complimentaryAccessGrant.create({ data: { id: "diagnostic-agency-id", userId: "diagnostic-owner-id", planId: "agency", status: "ACTIVE" } });
    await db.complimentaryAccessGrant.create({ data: { id: "diagnostic-unknown-id", userId: "diagnostic-owner-id", planId: "unknown", status: "ACTIVE" } });
    await db.complimentaryAccessGrant.create({ data: { id: "diagnostic-held-id", userId: "diagnostic-owner-id", planId: "agency", status: "ON_HOLD" } });
    await db.complimentaryAccessGrant.create({ data: { id: "diagnostic-other-id", userId: "another-owner-id", planId: "agency", status: "ACTIVE" } });
    const planIds = await new PrismaRepository(db).listActiveComplimentaryGrantPlanIds("diagnostic-owner-id");
    assert.deepEqual(planIds.sort(), ["agency", "pro", "unknown"], "the Prisma repository read selects only active rows for the exact owner");

    const repo = new MemoryRepository();
    repo.complimentaryAccessGrants.set("fixture-pro", { id: "fixture-pro", userId: "diagnostic-owner-id", planId: "pro", status: "ACTIVE", grantedByAdminId: "admin-fixture", reason: null, version: 1, createdAt: new Date(), updatedAt: new Date() });
    repo.complimentaryAccessGrants.set("fixture-agency", { id: "fixture-agency", userId: "diagnostic-owner-id", planId: "agency", status: "ACTIVE", grantedByAdminId: "admin-fixture", reason: null, version: 1, createdAt: new Date(), updatedAt: new Date() });
    repo.complimentaryAccessGrants.set("fixture-unknown", { id: "fixture-unknown", userId: "diagnostic-owner-id", planId: "unknown" as Exclude<PlanId, "free">, status: "ACTIVE", grantedByAdminId: "admin-fixture", reason: null, version: 1, createdAt: new Date(), updatedAt: new Date() });
    await repo.createCollection({ id: "diagnostic-collection", ownerId: "diagnostic-owner-id", name: "Diagnostic", visibility: "private", archived: false, mediaIds: [], createdAt: new Date() });
    const ctx = { ...context(repo, "diagnostic-owner-id"), runtimeMode: "database" as const };
    const detail = await getCollectionDetail(ctx, "diagnostic-collection");

    assert.equal(detail.sharingManagement?.recipientLimit, 25, "the existing owner plan and DTO limit remain unchanged");
    assert.equal(logs.length, 1);
    const event = JSON.parse(logs[0]!) as Record<string, unknown>;
    assert.deepEqual(event, {
      event: "collection_sharing_entitlement_diagnostic",
      runtimeMode: "database",
      buildCommit: "d5840f3",
      ownerSessionMatch: true,
      activeComplimentaryGrantFound: true,
      approvedPlanId: "agency",
      resolvedEffectivePlanId: "pro",
      recipientLimit: 25,
    });
    assert.equal(JSON.stringify(event).includes("diagnostic-owner-id"), false);
    assert.equal(JSON.stringify(event).includes("fixture-agency"), false);

    const unknownRepo = new MemoryRepository();
    unknownRepo.complimentaryAccessGrants.set("fixture-only-unknown", { id: "fixture-only-unknown", userId: "unknown-only-owner", planId: "unknown" as Exclude<PlanId, "free">, status: "ACTIVE", grantedByAdminId: "admin-fixture", reason: null, version: 1, createdAt: new Date(), updatedAt: new Date() });
    await unknownRepo.createCollection({ id: "unknown-only-collection", ownerId: "unknown-only-owner", name: "Unknown grant", visibility: "private", archived: false, mediaIds: [], createdAt: new Date() });
    const unknownDetail = await getCollectionDetail({ ...context(unknownRepo, "unknown-only-owner"), runtimeMode: "database" }, "unknown-only-collection");
    assert.equal(unknownDetail.sharingManagement?.recipientLimit, 0, "unrecognized grant plans do not change the existing effective entitlement");
    const unknownEvent = JSON.parse(logs[1]!) as Record<string, unknown>;
    assert.equal(unknownEvent["activeComplimentaryGrantFound"], true);
    assert.equal(unknownEvent["approvedPlanId"], null, "unknown plan IDs are never reported as approved");
  } finally {
    console.info = originalInfo;
    if (previousFlag === undefined) delete process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"];
    else process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"] = previousFlag;
    if (previousCommit === undefined) delete process.env["VERCEL_GIT_COMMIT_SHA"];
    else process.env["VERCEL_GIT_COMMIT_SHA"] = previousCommit;
  }
});

test("collection-sharing diagnostic query and logger failures do not affect the collection response", async () => {
  const previousFlag = process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"];
  const originalInfo = console.info;
  const logs: string[] = [];
  try {
    process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"] = "true";
    const repo = new MemoryRepository();
    repo.razorpaySubscriptions.set("subscription-diagnostic-owner", {
      userId: "diagnostic-owner", planId: "pro", interval: "weekly", status: "active", lastEventAt: 1,
      currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
    });
    await repo.createCollection({ id: "diagnostic-failure-collection", ownerId: "diagnostic-owner", name: "Diagnostic failure", visibility: "private", archived: false, mediaIds: [], createdAt: new Date() });
    repo.listActiveComplimentaryGrantPlanIds = async () => { throw new Error("synthetic private database detail"); };
    console.info = (message?: unknown) => { if (typeof message === "string") logs.push(message); };
    const ctx = { ...context(repo, "diagnostic-owner"), runtimeMode: "database" as const };
    assert.equal((await getCollectionDetail(ctx, "diagnostic-failure-collection")).sharingManagement?.recipientLimit, 25);
    assert.equal(logs.length, 0, "raw query failures are swallowed without logging");

    repo.listActiveComplimentaryGrantPlanIds = async () => [];
    console.info = () => { throw new Error("synthetic logger failure"); };
    assert.equal((await getCollectionDetail(ctx, "diagnostic-failure-collection")).sharingManagement?.recipientLimit, 25);
  } finally {
    console.info = originalInfo;
    if (previousFlag === undefined) delete process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"];
    else process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"] = previousFlag;
  }
});

test("collection-sharing diagnostic requires the exact flag, database runtime, and owner branch", async () => {
  const previousFlag = process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"];
  const originalInfo = console.info;
  const logs: string[] = [];
  try {
    console.info = (message?: unknown) => { if (typeof message === "string") logs.push(message); };
    const repo = new MemoryRepository();
    const owner = context(repo, "diagnostic-gate-owner");
    await repo.createCollection({ id: "diagnostic-gate-collection", ownerId: "diagnostic-gate-owner", name: "Diagnostic gate", visibility: "private", archived: false, mediaIds: [], createdAt: owner.now });
    repo.razorpaySubscriptions.set("subscription-diagnostic-gate-owner", {
      userId: "diagnostic-gate-owner", planId: "pro", interval: "weekly", status: "active", lastEventAt: 1,
      currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
    });

    process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"] = "TRUE";
    await getCollectionDetail({ ...owner, runtimeMode: "database" }, "diagnostic-gate-collection");
    process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"] = "true";
    await getCollectionDetail({ ...owner, runtimeMode: "local" }, "diagnostic-gate-collection");

    await repo.upsertGrant({ collectionId: "diagnostic-gate-collection", granteeId: "diagnostic-viewer", capabilities: ["view"], status: "active", expiresAt: null, grantedById: "diagnostic-gate-owner" });
    await getCollectionDetail({ ...context(repo, "diagnostic-viewer"), runtimeMode: "database" }, "diagnostic-gate-collection");
    assert.equal(logs.length, 0, "non-exact flag, non-database runtime and non-owner requests emit no diagnostic");
  } finally {
    console.info = originalInfo;
    if (previousFlag === undefined) delete process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"];
    else process.env["CLIPFORGE_COLLECTION_SHARING_DIAGNOSTIC"] = previousFlag;
  }
});

test("Free collection owner sees historical sharing state but no paid sharing creation controls", async () => {
  const repo = new MemoryRepository();
  const owner = context(repo, "free-owner");
  await repo.createCollection({ id: "free-shared", ownerId: "free-owner", name: "Historical share", visibility: "link", archived: false, mediaIds: [], createdAt: owner.now });
  await repo.upsertGrant({ collectionId: "free-shared", granteeId: "old-recipient", capabilities: ["view"], status: "active", expiresAt: null, grantedById: "free-owner" });
  const detail = await getCollectionDetail(owner, "free-shared");
  assert.equal(detail.sharingManagement?.recipientLimit, 0);
  assert.equal(detail.sharingManagement?.grants[0]?.granteeId, "old-recipient", "existing grant history remains visible");
  const html = renderToStaticMarkup(CollectionDetailView({ detail }));
  assert.match(html, /Your current plan does not include collection sharing/);
  assert.match(html, /Revoke access/);
  assert.doesNotMatch(html, /Grant access to someone/);
  assert.doesNotMatch(html, /Create one-time share link/);
});

test("collection owner gets a bulk template action preselecting every collection video; viewers do not", async () => {
  const repo = new MemoryRepository();
  const owner = context(repo, "owner");
  for (const id of ["video-one", "video-two"]) {
    await repo.addMediaIfStorageWithin(makeMedia({ id, ownerId: "owner", kind: "video", title: id }), { storageKey: `private/${id}`, thumbnailKey: null }, 10_000);
  }
  await repo.createCollection({ id: "template-collection", ownerId: "owner", name: "Campaign", visibility: "public_view", archived: false, mediaIds: ["video-one", "video-two"], createdAt: owner.now });
  const ownerHtml = renderToStaticMarkup(CollectionDetailView({ detail: await getCollectionDetail(owner, "template-collection") }));
  assert.match(ownerHtml, /Apply template to all videos/);
  assert.match(ownerHtml, /href="\/editor\/bulk\?media=video-one&amp;media=video-two"/);
  const viewerHtml = renderToStaticMarkup(CollectionDetailView({ detail: await getCollectionDetail(context(repo, "viewer"), "template-collection") }));
  assert.doesNotMatch(viewerHtml, /Apply template to all videos/);
});

test("collection videos play the exact completed edited export and show their template label", async () => {
  const repo = new MemoryRepository();
  const owner = context(repo, "owner");
  for (const id of ["edited", "custom"]) {
    await repo.addMediaIfStorageWithin(makeMedia({ id, ownerId: "owner", kind: "video", title: `${id}.mp4`, durationMs: 12_000, hasThumbnail: true }), { storageKey: `private/${id}`, thumbnailKey: `private/${id}-thumb` }, 20_000);
  }
  await repo.createCollection({ id: "preview-collection", ownerId: "owner", name: "Previews", visibility: "public_view", archived: false, mediaIds: ["edited", "custom"], createdAt: owner.now });

  const settings = { ...DEFAULT_EDITING_SETTINGS, aspect: "1:1" as const };
  await repo.saveVideoSettings({ id: "video-settings-edited", ownerId: "owner", name: "v:edited", settings, createdAt: owner.now });
  await repo.saveVideoSettings({ id: "video-settings-custom", ownerId: "owner", name: "v:custom", settings: { ...settings, zoom: 1.2 }, createdAt: owner.now });
  await repo.createTemplateIfWithinLimit({ id: "template-portrait", ownerId: "owner", name: "Portrait look", settings, createdAt: owner.now }, 5);
  const settingsHash = hashExportSettings("edited", toRenderSettings(settings, getPlan("free").features.maxResolution), null, null);
  await repo.saveRenderOutput({ id: "edited-output", sourceMediaId: "edited", ownerId: "owner", storageKey: "private/edited-export", sizeBytes: 4, settingsHash, createdAt: owner.now }, 20_000);

  const ownerHtml = renderToStaticMarkup(CollectionDetailView({ detail: await getCollectionDetail(owner, "preview-collection") }));
  assert.match(ownerHtml, /src="\/api\/renders\/preview\?id=edited-output"/);
  assert.match(ownerHtml, /Template: Portrait look/);
  assert.match(ownerHtml, /Edited export/);
  assert.match(ownerHtml, /Custom settings/);
  assert.match(ownerHtml, /Original · no matching export yet/);
  assert.match(ownerHtml, /src="\/api\/media\/file\?id=custom&amp;variant=preview"/);

  const viewerHtml = renderToStaticMarkup(CollectionDetailView({ detail: await getCollectionDetail(context(repo, "viewer"), "preview-collection") }));
  assert.match(viewerHtml, /Template details unavailable/);
  assert.doesNotMatch(viewerHtml, /Portrait look|edited-output|\/api\/renders\/preview/);
  assert.match(viewerHtml, /Playback is not included in this collection’s permissions/);
});

test("access-request views are owner/requester scoped and do not reveal private collection details", async () => {
  const repo = new MemoryRepository();
  const now = new Date("2026-11-06T12:00:00Z");
  await repo.createCollection({ id: "private-access-target", ownerId: "owner", name: "Confidential collection name", description: "Private notes", visibility: "private", archived: false, mediaIds: [], createdAt: now });
  await repo.createCollectionAccessRequest({ id: "access-request", collectionId: "private-access-target", requesterId: "recipient", requestedCapabilities: ["view"], now });

  const requesterOverview = await getCollectionsOverview(context(repo, "recipient"));
  assert.equal(requesterOverview.accessRequests.length, 1);
  const safeRequestJson = JSON.stringify(requesterOverview.accessRequests);
  assert.ok(safeRequestJson.includes("private-access-target"));
  assert.ok(!safeRequestJson.includes("Confidential collection name"));
  assert.ok(!safeRequestJson.includes("Private notes"));
  assert.deepEqual(requesterOverview.owned, []);
  assert.deepEqual(requesterOverview.sharedWithMe, []);

  const ownerDetail = await getCollectionDetail(context(repo, "owner"), "private-access-target");
  assert.equal(ownerDetail.pendingAccessRequests?.length, 1);
  assert.equal(ownerDetail.pendingAccessRequests?.[0]?.requesterId, "recipient");
  await assert.rejects(() => getCollectionDetail(context(repo, "stranger"), "private-access-target"), (error: unknown) => error instanceof AppError && error.status === 404);
  assert.deepEqual(await repo.listPendingCollectionAccessRequests("private-access-target", "stranger"), []);
  assert.equal((await repo.listCollectionAccessRequestsForRequester("stranger")).length, 0);
});

test("collection videos render as responsive cards while retaining the authorized import form", async () => {
  const repo = new MemoryRepository();
  await repo.addMediaIfStorageWithin(
    makeMedia({ id: "shared-video", ownerId: "owner", title: "Campaign reel" }),
    { storageKey: "private/shared-video", thumbnailKey: null },
    10_000,
  );
  await repo.createCollection({
    id: "shared-collection",
    ownerId: "owner",
    name: "Campaign",
    description: undefined,
    visibility: "private",
    archived: false,
    mediaIds: ["shared-video"],
    createdAt: new Date("2026-11-06T12:00:00Z"),
  });
  await repo.upsertGrant({
    collectionId: "shared-collection",
    granteeId: "recipient",
    capabilities: ["view", "import_copy"],
    status: "active",
    expiresAt: null,
    grantedById: "owner",
  });

  const detail = await getCollectionDetail(context(repo, "recipient"), "shared-collection");
  const html = renderToStaticMarkup(CollectionDetailView({ detail }));

  assert.match(html, /collection-video-grid/);
  assert.match(html, /collection-video-card/);
  assert.match(html, /Campaign reel/);
  assert.match(html, /action="\/api\/forms\/media-import"/);
  assert.match(html, /name="sourceMediaId" value="shared-video"/);
  assert.match(html, /name="warningAcknowledged"/);
});
