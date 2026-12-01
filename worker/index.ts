import { api } from "./api/app";
import { devIdentity, verifyAccessJwt } from "./auth";
import { handlePublic } from "./delivery";
import { IS_DEV, LOCAL_HOSTS, loadConfig } from "./env";

function isAdminHost(host: string, env: Env): boolean {
	const admin = env.ADMIN_HOSTNAME.toLowerCase();
	return (admin !== "" && host === admin) || (IS_DEV && LOCAL_HOSTS.has(host));
}

const text = (status: number, body: string, headers?: HeadersInit) =>
	new Response(body, {
		status,
		headers: {
			"Content-Type": "text/plain",
			"Cache-Control": "no-store",
			...headers,
		},
	});

async function handleAdmin(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	if (new URL(request.url).pathname.startsWith("/api/")) {
		return api.fetch(request, env, ctx);
	}
	// SPA shell and static assets (architecture §2): Access JWT (no D1 lookup) or the dev identity.
	if (request.method !== "GET" && request.method !== "HEAD")
		return text(405, "Method Not Allowed", { Allow: "GET, HEAD" });
	if (!devIdentity(request)) {
		try {
			await verifyAccessJwt(request, loadConfig(env));
		} catch {
			return text(401, "Unauthorized");
		}
	}
	const res = await env.ASSETS.fetch(request);
	const headers = new Headers(res.headers);
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Referrer-Policy", "no-referrer");
	if (!IS_DEV)
		headers.set(
			"Content-Security-Policy",
			"default-src 'self'; connect-src 'self' https://*.r2.cloudflarestorage.com; img-src 'self' data:; frame-ancestors 'none'",
		);
	return new Response(res.body, { status: res.status, headers });
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const host = new URL(request.url).hostname.toLowerCase();
		return isAdminHost(host, env)
			? handleAdmin(request, env, ctx)
			: handlePublic(request, env);
	},
} satisfies ExportedHandler<Env>;
