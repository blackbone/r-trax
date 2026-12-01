import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, seedUser } from "../helpers/api";
import { getCurrent, historyOf, readyVersion } from "../helpers/publish";
import { serveS3 } from "../helpers/s3";
import { seedFullTrack } from "../helpers/seed";

serveJwks();
beforeEach(serveS3);
afterEach(() => vi.restoreAllMocks());
const bucket = env.R2_WEB;
const revision = (t: string) =>
	env.DB.prepare("SELECT pointer_revision AS r FROM tracks WHERE id = ?1")
		.bind(t)
		.first<number>("r");

describe("GET current", () => {
	it("68: no object → null, source none, revision 0, nothing written", async () => {
		await seedFullTrack({ id: "cu68" });
		const put = vi.spyOn(bucket, "put");
		expect(await getCurrent("cu68")).toEqual({
			trackId: "cu68",
			version: null,
			valid: false,
			versionState: null,
			revision: 0,
			etag: null,
			source: "none",
			drift: false,
			pendingOperationId: null,
			previousVersion: null,
			observedAt: null,
			urls: { stableTemplate: "https://cu68.example.org/{path}" },
		});
		expect(put).not.toHaveBeenCalled();
		expect(await historyOf("cu68")).toEqual([]);
	});

	it("69: an external write is drift, recorded once with actor external/unknown", async () => {
		await seedFullTrack({ id: "cu69" });
		await readyVersion("cu69", "v1");
		await bucket.put("cu69/current", " v1\n");
		const c = await getCurrent("cu69");
		expect(c).toMatchObject({
			version: "v1",
			valid: true,
			versionState: "ready",
			revision: 1,
			source: "external",
			drift: true,
			etag: (await bucket.head("cu69/current"))?.etag,
		});
		expect(c.observedAt).toEqual(expect.any(String));
		const again = await getCurrent("cu69");
		expect(again.revision).toBe(1);
		expect(await historyOf("cu69", "pointer.external_change")).toMatchObject([
			{
				actor_type: "external",
				actor_id: "unknown",
				old_value: null,
				new_value: "v1",
				revision: 1,
			},
		]);
	});

	it("70: an external deletion → version null, source external", async () => {
		await seedFullTrack({ id: "cu70" });
		await bucket.put("cu70/current", "v1");
		await getCurrent("cu70");
		await bucket.delete("cu70/current");
		expect(await getCurrent("cu70")).toMatchObject({
			version: null,
			valid: false,
			etag: null,
			source: "external",
			revision: 2,
		});
		expect((await historyOf("cu70")).at(-1)).toMatchObject({
			action: "pointer.external_change",
			old_value: "v1",
			new_value: null,
		});
	});

	it("71: an invalid body is valid false; an unregistered id has no version state", async () => {
		await seedFullTrack({ id: "cu71" });
		await bucket.put("cu71/current", "not a version!");
		expect(await getCurrent("cu71")).toMatchObject({
			version: "not a version!",
			valid: false,
			versionState: null,
		});
		await bucket.put("cu71/current", "v404");
		expect(await getCurrent("cu71")).toMatchObject({
			version: "v404",
			valid: true,
			versionState: null,
			revision: 2,
		});
		await bucket.put("cu71/current", "x".repeat(300));
		const big = await getCurrent("cu71");
		expect(big.valid).toBe(false);
		expect((big.version ?? "").length).toBeLessThanOrEqual(256);
	});

	it("72: identical bytes rewritten externally record no change", async () => {
		await seedFullTrack({ id: "cu72" });
		await bucket.put("cu72/current", "v1");
		await getCurrent("cu72");
		await bucket.put("cu72/current", "v1");
		await getCurrent("cu72");
		expect(await revision("cu72")).toBe(1);
		expect(await historyOf("cu72")).toHaveLength(1);
	});

	it("two concurrent readers record one external change", async () => {
		await seedFullTrack({ id: "cu74" });
		await bucket.put("cu74/current", "v1");
		const real = env.DB.batch.bind(env.DB);
		let first = true;
		vi.spyOn(env.DB, "batch").mockImplementation(async (s) => {
			// The other reader commits between this reader's read and its commit.
			if (first) {
				first = false;
				await getCurrent("cu74");
			}
			return real(s);
		});
		expect((await getCurrent("cu74")).revision).toBe(1);
		expect(await revision("cu74")).toBe(1);
		expect(await historyOf("cu74", "pointer.external_change")).toHaveLength(1);
	});

	it("needs read on the track; history pages newest first", async () => {
		await seedFullTrack({ id: "cu73" });
		const stranger = { email: "stranger@example.org" };
		await seedUser(stranger.email, false, {});
		const denied = await call("GET", "/tracks/cu73/current", { as: stranger });
		expect(denied.status).toBe(403);
		expect(await denied.json()).toMatchObject({ code: "track_forbidden" });
		const h = await call("GET", "/tracks/cu73/history", { as: stranger });
		expect(h.status).toBe(403);

		await bucket.put("cu73/current", "a");
		await getCurrent("cu73");
		await bucket.put("cu73/current", "b");
		await getCurrent("cu73");
		const res = await call("GET", "/tracks/cu73/history?limit=1", {
			as: { commonName: "ci.access" },
		});
		const page = await res.json<{
			items: { newValue: string; actor: unknown }[];
			nextCursor: string;
		}>();
		expect(page.items).toMatchObject([
			{ newValue: "b", actor: { type: "external", id: "unknown" } },
		]);
		const next = await call(
			"GET",
			`/tracks/cu73/history?limit=1&cursor=${page.nextCursor}`,
			{ as: { commonName: "ci.access" } },
		);
		expect(
			(await next.json<{ items: { newValue: string }[] }>()).items[0].newValue,
		).toBe("a");
		const missing = await call("GET", "/tracks/none/history", {
			as: { commonName: "ci.access" },
		});
		expect(missing.status).toBe(404);
	});
});
