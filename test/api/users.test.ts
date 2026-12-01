import { beforeAll, describe, expect, it } from "vitest";
import { serveJwks } from "../helpers/access";
import { call, SERVICE, seedTrack, seedUser } from "../helpers/api";

serveJwks();

const ADMIN = { email: "admin@example.org" };
const READER = { email: "reader@example.org" };

beforeAll(async () => {
	await seedTrack("alpha");
	await seedTrack("beta");
	await seedUser(ADMIN.email, true);
	await seedUser(READER.email, false, {
		alpha: { read: true, upload: false, activate: false },
	});
});

describe("users", () => {
	it("creates, lists, updates and deletes a user (admin only)", async () => {
		const put = await call("PUT", "/users/Ana@Example.org", {
			as: ADMIN,
			body: {
				admin: false,
				tracks: [
					{ trackId: "beta", read: false, upload: true, activate: false },
				],
			},
		});
		expect(put.status).toBe(200);
		const user = await put.json();
		expect(user).toMatchObject({
			email: "ana@example.org",
			admin: false,
			tracks: [{ trackId: "beta", read: true, upload: true, activate: false }], // upload implies read
		});

		const me = await call("GET", "/me", { as: { email: "ana@example.org" } });
		expect(await me.json()).toMatchObject({
			admin: false,
			tracks: [{ trackId: "beta", read: true, upload: true, activate: false }],
		});

		const updated = await call("PUT", "/users/ana@example.org", {
			as: SERVICE,
			body: {
				admin: false,
				tracks: [
					{ trackId: "alpha", read: true, upload: false, activate: true },
				],
			},
		});
		expect(((await updated.json()) as { tracks: unknown }).tracks).toEqual([
			{ trackId: "alpha", read: true, upload: false, activate: true },
		]);

		const list = (await (
			await call("GET", "/users", { as: ADMIN })
		).json()) as {
			items: { email: string }[];
			nextCursor: string | null;
		};
		expect(list.items.map((u) => u.email)).toEqual([
			"admin@example.org",
			"ana@example.org",
			"reader@example.org",
		]);
		expect(list.nextCursor).toBeNull();

		const del = await call("DELETE", "/users/ana@example.org", { as: ADMIN });
		expect(del.status).toBe(204);
		const again = await call("DELETE", "/users/ana@example.org", { as: ADMIN });
		expect(again.status).toBe(404);
		expect(await again.json()).toMatchObject({ code: "user_not_found" });
		expect(
			(await call("GET", "/me", { as: { email: "ana@example.org" } })).status,
		).toBe(403);

		const history = (await (
			await call("GET", "/users/history", { as: ADMIN })
		).json()) as {
			items: {
				action: string;
				trackId: null;
				actor: { type: string; id: string };
			}[];
		};
		expect(history.items.map((h) => h.action)).toEqual([
			"user.delete",
			"user.upsert",
			"user.upsert",
		]);
		expect(history.items[1].actor).toEqual({
			type: "service",
			id: "ci.access",
		});
	});

	it("pages with a cursor and rejects a malformed one", async () => {
		const p1 = (await (
			await call("GET", "/users?limit=1", { as: ADMIN })
		).json()) as {
			items: { email: string }[];
			nextCursor: string;
		};
		expect(p1.items.map((u) => u.email)).toEqual(["admin@example.org"]);
		const p2 = (await (
			await call("GET", `/users?limit=1&cursor=${p1.nextCursor}`, { as: ADMIN })
		).json()) as { items: { email: string }[] };
		expect(p2.items.map((u) => u.email)).toEqual(["reader@example.org"]);
		const bad = await call("GET", "/users?cursor=%%%", { as: ADMIN });
		expect(bad.status).toBe(400);
		expect(await bad.json()).toMatchObject({ code: "invalid_cursor" });
	});

	it("refuses non-admins", async () => {
		for (const [method, path] of [
			["GET", "/users"],
			["GET", "/users/history"],
			["PUT", "/users/x@example.org"],
			["DELETE", "/users/admin@example.org"],
			["GET", "/buckets"],
		]) {
			const res = await call(method, path, {
				as: READER,
				body: method === "PUT" ? { admin: true, tracks: [] } : undefined,
			});
			expect(res.status, `${method} ${path}`).toBe(403);
			expect(await res.json()).toMatchObject({ code: "admin_required" });
		}
	});

	it("rejects unknown tracks and never removes the last admin", async () => {
		const res = await call("PUT", "/users/x@example.org", {
			as: ADMIN,
			body: {
				admin: false,
				tracks: [
					{ trackId: "nope", read: true, upload: false, activate: false },
				],
			},
		});
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({
			code: "track_not_found",
			details: { trackId: "nope" },
		});

		const demote = await call("PUT", "/users/admin@example.org", {
			as: ADMIN,
			body: { admin: false, tracks: [] },
		});
		expect(demote.status).toBe(409);
		expect(await demote.json()).toMatchObject({ code: "last_admin" });
		const del = await call("DELETE", "/users/admin@example.org", {
			as: SERVICE,
		});
		expect(del.status).toBe(409);
		expect((await call("GET", "/me", { as: ADMIN })).status).toBe(200);
	});
});
