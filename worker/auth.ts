import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import { all, batch, now, stmt } from "./db";
import { type Actor, type Config, DEV_EMAIL, IS_DEV, LOCAL_HOSTS } from "./env";
import { ApiError } from "./errors";
import { newRequestId } from "./ids";
import { log, scrub } from "./log";

export type Permission = "read" | "upload" | "activate";
export type Identity = {
	type: "user" | "service";
	/** user: lower-case email; service: Access client id (common_name). */
	id: string;
	admin: boolean;
	/** Empty for admins. */
	tracks: Record<string, Record<Permission, boolean>>;
};

// One remote key set per team domain per isolate (jose caches the keys inside it).
const keySets = new Map<string, JWTVerifyGetKey>();
let keySetOverride: JWTVerifyGetKey | null = null;

/** Tests may replace the remote JWKS with a local one (e.g. jose createLocalJWKSet); null restores it. */
export function setJwksForTests(getKey: JWTVerifyGetKey | null): void {
	keySetOverride = getKey;
}

function keySet(teamDomain: string): JWTVerifyGetKey {
	if (keySetOverride) return keySetOverride;
	let ks = keySets.get(teamDomain);
	if (!ks) {
		ks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
		keySets.set(teamDomain, ks);
	}
	return ks;
}

const unauthenticated = () =>
	new ApiError(
		"unauthenticated",
		"Sign in through Cloudflare Access: the request carries no valid Access token.",
	);

function tokenOf(request: Request): string | null {
	const h = request.headers.get("Cf-Access-Jwt-Assertion");
	if (h) return h;
	const cookie = request.headers.get("Cookie") ?? "";
	const m = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie);
	return m ? m[1] : null;
}

/** Signature, issuer, audience and expiry; no D1 lookup. Throws unauthenticated. */
export async function verifyAccessJwt(
	request: Request,
	cfg: Config,
): Promise<{ email?: string; commonName?: string; sub?: string }> {
	const token = tokenOf(request);
	if (!token) {
		log("info", "auth.rejected", { reason: "missing_token" });
		throw unauthenticated();
	}
	try {
		const { payload } = await jwtVerify(token, keySet(cfg.accessTeamDomain), {
			issuer: cfg.accessTeamDomain,
			audience: cfg.accessAud,
			algorithms: ["RS256"],
		});
		const s = (v: unknown) =>
			typeof v === "string" && v !== "" ? v : undefined;
		return {
			email: s(payload.email),
			commonName: s(payload.common_name),
			sub: s(payload.sub),
		};
	} catch (e) {
		log("info", "auth.rejected", {
			reason: e instanceof Error ? scrub(e.name) : "unknown",
		});
		throw unauthenticated();
	}
}

/**
 * §6.4: the dev identity exists only for a loopback hostname (never delivered by Cloudflare's edge)
 * AND only in a Vite dev / Vitest build. No variable, flag or header can enable it.
 */
export function devIdentity(request: Request): Identity | null {
	if (!IS_DEV || !LOCAL_HOSTS.has(new URL(request.url).hostname)) return null;
	return { type: "user", id: DEV_EMAIL, admin: true, tracks: {} };
}

/**
 * Owner addendum A1: while the users table is empty, the first human who passes Access is stored as
 * an admin row (atomic: two simultaneous first logins cannot both win). The only place that knows
 * who the bootstrap admin is.
 */
export async function isBootstrapAdmin(
	email: string,
	env: Env,
	_cfg: Config,
	requestId: string = newRequestId(),
): Promise<boolean> {
	const t = now();
	const [ins] = await batch(env.DB, [
		stmt(
			env.DB,
			"INSERT INTO users (email, is_admin, created_by, created_at, updated_at) SELECT ?1, 1, ?1, ?2, ?2 WHERE NOT EXISTS (SELECT 1 FROM users) RETURNING email",
			email,
			t,
		),
		// Recorded only when the insert above won (the table then holds exactly this one row).
		stmt(
			env.DB,
			`INSERT INTO history (at, track_id, actor_type, actor_id, action, outcome, new_value, request_id, details)
			 SELECT ?1, NULL, 'system', 'r-trax', 'user.upsert', 'succeeded', ?2, ?3, '{"bootstrap":true}'
			 WHERE (SELECT count(*) FROM users) = 1 AND EXISTS (SELECT 1 FROM users WHERE email = ?2 AND created_at = ?1 AND created_by = ?2)`,
			t,
			email,
			requestId,
		),
	]);
	return ins.results.length === 1;
}

type PermRow = {
	is_admin: number;
	track_id: string | null;
	can_read: number | null;
	can_upload: number | null;
	can_activate: number | null;
};

/** Throws setup_incomplete while ACCESS_TEAM_DOMAIN or ACCESS_AUD is empty: no Access, no admin. */
export function assertAccessConfigured(cfg: Config): void {
	const missing = [
		...(cfg.accessTeamDomain ? [] : ["ACCESS_TEAM_DOMAIN"]),
		...(cfg.accessAud ? [] : ["ACCESS_AUD"]),
	];
	if (missing.length === 0) return;
	const steps = [
		...(cfg.accessTeamDomain
			? []
			: [
					"Set ACCESS_TEAM_DOMAIN to https://<team>.cloudflareaccess.com (Zero Trust > Settings).",
				]),
		...(cfg.accessAud
			? []
			: [
					"Set ACCESS_AUD: in the Cloudflare dashboard open this Worker > Settings > Domains & Routes, turn on Cloudflare Access for workers.dev (or protect ADMIN_HOSTNAME with an Access application), copy the AUD tag and add it as the variable ACCESS_AUD under Settings > Variables and Secrets.",
				]),
	];
	throw new ApiError(
		"setup_incomplete",
		`Cloudflare Access is not configured. ${steps.join(" ")}`,
		{ missing },
	);
}

/** §6.2. Throws unauthenticated | user_not_registered | setup_incomplete. */
export async function authenticate(
	request: Request,
	env: Env,
	cfg: Config,
	requestId?: string,
): Promise<Identity> {
	const dev = devIdentity(request);
	if (dev) return dev;
	assertAccessConfigured(cfg);
	const claims = await verifyAccessJwt(request, cfg);
	if (claims.email) {
		const email = claims.email.toLowerCase();
		const rows = await all<PermRow>(
			env.DB,
			"SELECT u.is_admin, p.track_id, p.can_read, p.can_upload, p.can_activate FROM users u LEFT JOIN user_track_permissions p ON p.email = u.email WHERE u.email = ?1",
			email,
		);
		if (rows.length === 0) {
			if (await isBootstrapAdmin(email, env, cfg, requestId))
				return { type: "user", id: email, admin: true, tracks: {} };
			log("info", "auth.rejected", { reason: "user_not_registered" });
			throw new ApiError(
				"user_not_registered",
				`${email} is signed in through Cloudflare Access but is not registered in r-trax. Ask an administrator to add this address on the Users screen.`,
			);
		}
		const admin = rows[0].is_admin === 1;
		const tracks: Identity["tracks"] = {};
		if (!admin)
			for (const r of rows)
				if (r.track_id !== null)
					tracks[r.track_id] = {
						read: r.can_read === 1,
						upload: r.can_upload === 1,
						activate: r.can_activate === 1,
					};
		return { type: "user", id: email, admin, tracks };
	}
	if (claims.commonName && !claims.sub)
		return { type: "service", id: claims.commonName, admin: true, tracks: {} };
	log("info", "auth.rejected", { reason: "unknown_principal" });
	throw unauthenticated();
}

export function can(id: Identity, trackId: string, p: Permission): boolean {
	return id.admin || id.tracks[trackId]?.[p] === true;
}

export function requireAdmin(id: Identity): void {
	if (!id.admin)
		throw new ApiError(
			"admin_required",
			"This action needs an administrator. Ask an administrator to perform it or to grant you the admin role.",
		);
}

export function requireTrack(
	id: Identity,
	trackId: string,
	p: Permission,
): void {
	if (!can(id, trackId, p))
		throw new ApiError(
			"track_forbidden",
			`You do not have the ${p} permission on track ${trackId}. Ask an administrator to grant it.`,
			{ trackId, permission: p },
		);
}

export function actorOf(id: Identity): Actor {
	return { actorType: id.type, actorId: id.id };
}

/**
 * §6.5: a state-changing request (POST/PATCH/PUT/DELETE) from a browser must be same-origin.
 * Non-browser clients send neither Origin nor Sec-Fetch-Site.
 */
export function assertSameOrigin(request: Request): void {
	if (!["POST", "PATCH", "PUT", "DELETE"].includes(request.method)) return;
	const origin = request.headers.get("Origin");
	const site = request.headers.get("Sec-Fetch-Site");
	if (
		(origin !== null && origin !== new URL(request.url).origin) ||
		(site !== null && site !== "same-origin" && site !== "none")
	)
		throw new ApiError(
			"cross_origin_forbidden",
			"State-changing requests must come from the r-trax admin page itself. Open the admin UI on its own hostname and retry.",
		);
}
