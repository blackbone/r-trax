import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { HttpResponse, http } from "msw";
import { beforeEach } from "vitest";
import { network } from "./network";

export const TEAM = "https://team.test";
export const AUD = "test-aud";
const KID = "test-key";

const signing = await generateKeyPair("RS256", { extractable: true });
/** A second key pair published nowhere: tokens signed with it have a bad signature. */
export const foreignKey = (await generateKeyPair("RS256")).privateKey;

const jwks = {
	keys: [{ ...(await exportJWK(signing.publicKey)), kid: KID, alg: "RS256" }],
};

/** Serves the JWKS at https://team.test/cdn-cgi/access/certs for every test of the calling file. */
export function serveJwks(): void {
	beforeEach(() => {
		network.use(
			http.get(`${TEAM}/cdn-cgi/access/certs`, () => HttpResponse.json(jwks)),
		);
	});
}

export type Principal = { email: string } | { commonName: string };

/** An Access JWT for a human ({ email }) or a service token ({ commonName }, empty sub). */
export function mintJwt(
	who: Principal,
	o: {
		aud?: string;
		iss?: string;
		exp?: number;
		key?: CryptoKey;
		claims?: JWTPayload;
	} = {},
): Promise<string> {
	const claims =
		"email" in who
			? { email: who.email, sub: crypto.randomUUID() }
			: { common_name: who.commonName, sub: "" };
	return new SignJWT({ ...claims, ...o.claims })
		.setProtectedHeader({ alg: "RS256", kid: KID })
		.setIssuer(o.iss ?? TEAM)
		.setAudience(o.aud ?? AUD)
		.setIssuedAt()
		.setExpirationTime(o.exp ?? "5m")
		.sign(o.key ?? signing.privateKey);
}
