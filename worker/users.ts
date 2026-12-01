import type { UserDto, UserInput } from "./api/schemas";
import { actorOf } from "./auth";
import {
	AssertFailed,
	all,
	assertStmt,
	batch,
	decodeCursor,
	now,
	one,
	type Page,
	stmt,
	toPage,
} from "./db";
import type { Ctx } from "./env";
import { ApiError } from "./errors";
import { historyStmt } from "./history";

type UserRow = {
	email: string;
	is_admin: number;
	created_at: number;
	updated_at: number;
	perms: string; // JSON array of [track_id, can_read, can_upload, can_activate]
};

const SELECT_USERS = `SELECT u.email, u.is_admin, u.created_at, u.updated_at,
	(SELECT json_group_array(json_array(p.track_id, p.can_read, p.can_upload, p.can_activate))
	 FROM (SELECT * FROM user_track_permissions WHERE email = u.email ORDER BY track_id) p) AS perms
	FROM users u`;

function toUserDto(r: UserRow): UserDto {
	const perms = JSON.parse(r.perms) as [string, number, number, number][];
	return {
		email: r.email,
		admin: r.is_admin === 1,
		tracks: perms.map(([trackId, read, upload, activate]) => ({
			trackId,
			read: read === 1,
			upload: upload === 1,
			activate: activate === 1,
		})),
		createdAt: new Date(r.created_at).toISOString(),
		updatedAt: new Date(r.updated_at).toISOString(),
	};
}

export async function listUsers(
	ctx: Ctx,
	cursor: string | undefined,
	limit: number,
): Promise<Page<UserDto>> {
	const after = decodeCursor(cursor, 1);
	const rows = await all<UserRow>(
		ctx.db,
		`${SELECT_USERS} WHERE u.email > ?1 ORDER BY u.email LIMIT ?2`,
		after ? String(after[0]) : "",
		limit + 1,
	);
	const page = toPage(rows, limit, (r) => [r.email]);
	return { items: page.items.map(toUserDto), nextCursor: page.nextCursor };
}

const lastAdmin = () =>
	new ApiError(
		"last_admin",
		"This change would leave r-trax without an administrator. Make another user an administrator first.",
	);

const adminRemains = (db: D1Database) =>
	assertStmt(db, "state", "EXISTS (SELECT 1 FROM users WHERE is_admin = 1)");

/** Creates or replaces the whole record (architecture §6.6). `upload` and `activate` imply `read`. */
export async function putUser(
	ctx: Ctx,
	email: string,
	input: UserInput,
): Promise<UserDto> {
	const { db } = ctx;
	email = email.toLowerCase();
	const tracks = input.tracks.map((p) => ({
		trackId: p.trackId,
		read: p.read || p.upload || p.activate,
		upload: p.upload,
		activate: p.activate,
	}));
	const tracksJson = JSON.stringify(tracks);
	const unknown = await one<{ value: string }>(
		db,
		"SELECT value FROM json_each(?1) WHERE value NOT IN (SELECT id FROM tracks) LIMIT 1",
		JSON.stringify(tracks.map((p) => p.trackId)),
	);
	if (unknown)
		throw new ApiError(
			"track_not_found",
			`Track ${unknown.value} does not exist. Remove it from the permission list.`,
			{ trackId: unknown.value },
		);
	const t = now();
	const actor = actorOf(ctx.id);
	try {
		await batch(db, [
			stmt(
				db,
				"INSERT INTO users (email, is_admin, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4) ON CONFLICT (email) DO UPDATE SET is_admin = ?2, updated_at = ?4",
				email,
				input.admin ? 1 : 0,
				actor.actorId,
				t,
			),
			adminRemains(db),
			stmt(db, "DELETE FROM user_track_permissions WHERE email = ?1", email),
			stmt(
				db,
				`INSERT INTO user_track_permissions (email, track_id, can_read, can_upload, can_activate)
				 SELECT ?1, j.value ->> '$.trackId', j.value ->> '$.read', j.value ->> '$.upload', j.value ->> '$.activate'
				 FROM json_each(?2) j WHERE true ON CONFLICT DO NOTHING`,
				email,
				tracksJson,
			),
			historyStmt(db, {
				trackId: null,
				actor,
				action: "user.upsert",
				outcome: "succeeded",
				newValue: JSON.stringify({ email, admin: input.admin, tracks }),
				requestId: ctx.requestId,
			}),
		]);
	} catch (e) {
		if (e instanceof AssertFailed) throw lastAdmin();
		throw e;
	}
	const row = await one<UserRow>(
		db,
		`${SELECT_USERS} WHERE u.email = ?1`,
		email,
	);
	return toUserDto(row as UserRow);
}

export async function deleteUser(ctx: Ctx, email: string): Promise<void> {
	const { db } = ctx;
	email = email.toLowerCase();
	const exists = await one(db, "SELECT 1 FROM users WHERE email = ?1", email);
	if (!exists)
		throw new ApiError("user_not_found", `User ${email} does not exist.`);
	try {
		await batch(db, [
			stmt(db, "DELETE FROM users WHERE email = ?1", email),
			adminRemains(db),
			historyStmt(db, {
				trackId: null,
				actor: actorOf(ctx.id),
				action: "user.delete",
				outcome: "succeeded",
				oldValue: email,
				requestId: ctx.requestId,
			}),
		]);
	} catch (e) {
		if (e instanceof AssertFailed) throw lastAdmin();
		throw e;
	}
}
