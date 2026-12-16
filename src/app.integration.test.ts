import type { EventEmitter } from "node:events";
import { inspect } from "node:util";

import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { decodeJwt } from "jose";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { newApiKey } from "~/auth/new-api-key";
import { appSecrets, auditLogs } from "~/db/schema";
import { invalidateAccessToken } from "~/dingtalk/access-token";
import {
	type DingtalkCredentials,
	DingtalkError,
	fetchAccessToken,
} from "~/dingtalk/client";
import { checkEmployment, type Employment } from "~/dingtalk/employment";
import { fetchOrg } from "~/dingtalk/fetch-org";
import { apiKeyEntryId } from "~/domain/api-key";
import { CLIENT_SCOPE } from "~/domain/oidc-client";
import type { OrgApiDirectoryResponse } from "~/domain/org-api";
import type { FetchedOrg } from "~/domain/org-sync";
import { SYNC_TRIGGER_SUMMARY } from "~/domain/sync";
import { type IdpEnv, parseEnv } from "~/env";
import { createOidcProvider } from "~/oidc/provider";
import { AUDIT_ACTIONS, accessTokenKey } from "~/resources";
import {
	ageOrgSync,
	fetchedOrg,
	holdLease,
	member,
	passCooldown,
	ROOT_DEPT,
	resetOrgSync,
	seedOrgSync,
} from "~/sync/testing";

import { buildApp } from "./app";
import { closeDeps, createDeps, type Deps } from "./deps";
import { idpEnvSchema } from "./env";

/**
 * 路由契约：OIDC 挂载不吞路由、静态 client、REST 面鉴权与错误翻译。
 *
 * mock 两个钉钉出口，成败由 `tokenError` / `orgFailure` 控制；`fetchOrg` 按 token 返回
 * 可区分的组织。扫码换身份给出 `scannedUnionId`，实时校验给出 `employment`。
 * ⚠️ 别往 buildApp 里加启动即外呼的逻辑：这里会拿假凭证去真打钉钉。
 */
let tokenError: Error | null = null;
let orgFailure: "ip-blocked" | "internal" | null = null;
let scannedUnionId = "";
let employment: Employment = "employee";
vi.mock("~/dingtalk/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("~/dingtalk/client")>()),
	fetchAccessToken: vi.fn(async (cred: DingtalkCredentials) => {
		if (tokenError) throw tokenError;
		return {
			accessToken: `tok-${cred.clientId}`,
			expiresAt: Math.floor(Date.now() / 1000) + 7200,
		};
	}),
	getUserAccessToken: vi.fn(async () => ({ accessToken: "itest-user-token" })),
	getContactUser: vi.fn(async () => ({ unionId: scannedUnionId })),
}));
vi.mock("~/dingtalk/employment", () => ({
	checkEmployment: vi.fn(async () => employment),
}));
vi.mock("~/dingtalk/fetch-org", async () => {
	const { DingtalkError } = await import("~/dingtalk/client");
	return {
		fetchOrg: vi.fn(async (token: string) => {
			if (orgFailure === "ip-blocked") {
				throw new DingtalkError("ip 不在白名单", { errcode: 60020 });
			}
			if (orgFailure === "internal") {
				throw new Error('relation "secret_table" does not exist');
			}
			return {
				departments: [
					{ id: 1, parentId: null, name: "根部门", ancestorIds: [] },
				],
				membersByDept: [
					{
						deptId: 1,
						members: [
							{
								userid: `userid-${token}`,
								name: token,
								org_email: `${token}@example.com`,
								unionid: `union-${token}`,
							},
						],
					},
				],
			};
		}),
	};
});

function generateKey(name: string) {
	const r = newApiKey(name);
	if (!r.success) throw new Error("生成 API key 失败");
	return { key: r.data.key, id: apiKeyEntryId(r.data), entry: r.data };
}

const url = process.env.DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("IdP 路由契约 (需要 DATABASE_URL)", () => {
	let env: IdpEnv;
	let deps: Deps;
	let app: FastifyInstance;

	// HOST 必须与 PUBLIC_ORIGIN 一致：discovery 的端点 URL 由请求 Host 头派生
	const HOST = "localhost:13001";
	const ISSUER = `http://${HOST}/oidc`;
	const DINGTALK_APP_KEY = "itest-appkey";
	const CLIENT_A = {
		type: "oidc",
		name: "itest-authentik-prod",
		id: "6f1c2a0e-9b7d-4c1e-8f3a-2d5e7b9c0a14",
		secret: "itest-client-a-secret-0123456789abcdef",
		redirectUris: ["https://sso.example.com/source/oauth/callback/dingorg/"],
	} as const;
	const CLIENT_B = {
		type: "oidc",
		name: "itest-authentik-staging",
		id: "0d8682fc-11a1-4324-bdd0-edc189c26d7d",
		secret: "itest-client-b-secret-0123456789abcdef",
		redirectUris: [
			"https://sso-stg.example.com/source/oauth/callback/dingorg/",
		],
		redirectUriRegexes: ["https://pr-\\d+\\.preview\\.example\\.com/callback"],
	} as const;
	// REST 面的调用方：与 client 无关的两把 API key
	const KEY_HR = generateKey("itest-hr-system");
	const KEY_BI = generateKey("itest-bi");

	beforeAll(async () => {
		env = parseEnv(idpEnvSchema, {
			DATABASE_URL: url,
			DINGTALK_APP_KEY,
			DINGTALK_APP_SECRET: "x",
			PUBLIC_ORIGIN: `http://${HOST}`,
			AUTH_JSON: JSON.stringify([
				CLIENT_A,
				CLIENT_B,
				KEY_HR.entry,
				KEY_BI.entry,
			]),
		});
		deps = createDeps(env);
		app = await buildApp(deps, env);
		await app.ready();
	});

	afterAll(async () => {
		await app.close();
		await closeDeps(deps);
	});

	// 回到「从没同步过」：清空组织同步（冷却、租约跟着清掉）与 token 的两级缓存
	async function resetOwnSync() {
		tokenError = null;
		orgFailure = null;
		await resetOrgSync(deps.db);
		await deps.db
			.delete(appSecrets)
			.where(eq(appSecrets.key, accessTokenKey(DINGTALK_APP_KEY)));
		// 不匹配的 badToken：条件删除不命中，只清进程内
		await invalidateAccessToken(deps.db, DINGTALK_APP_KEY, "itest-clear");
	}

	it("healthz 返回 200 —— 确认 oidc 挂载没有吞掉 fastify 自有路由", async () => {
		const res = await app.inject({ method: "GET", url: "/healthz" });
		expect(res.statusCode).toBe(200);
	});

	it("OIDC discovery 可用且 issuer/端点带 /oidc 前缀", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/oidc/.well-known/openid-configuration",
			headers: { host: HOST },
		});
		expect(res.statusCode).toBe(200);
		const doc = res.json() as Record<string, string>;
		expect(doc.issuer).toBe(ISSUER);
		expect(doc.authorization_endpoint).toBe(`${ISSUER}/auth`);
		expect(doc.token_endpoint).toBe(`${ISSUER}/token`);
		expect(doc.jwks_uri).toBe(`${ISSUER}/jwks`);
	});

	// scope 由 provider 从 `claims` 映射派生，断了不会报错。roles 是下游的事
	it("discovery 暴露适配器承诺的 scope，且不含 roles", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/oidc/.well-known/openid-configuration",
			headers: { host: HOST },
		});
		const doc = res.json() as {
			scopes_supported: string[];
			claims_supported: string[];
		};
		expect(doc.scopes_supported).toEqual(
			expect.arrayContaining(CLIENT_SCOPE.split(" ")),
		);
		expect(doc.claims_supported).toEqual(
			expect.arrayContaining([
				"sub",
				"name",
				"preferred_username",
				"email",
				"dept_ids",
			]),
		);
		expect(doc.scopes_supported).not.toContain("roles");
		expect(doc.claims_supported).not.toContain("roles");
	});

	describe("静态 client（AUTH_JSON 的 oidc 项）", () => {
		// RFC 7636 附录 B 的示例（强制 PKCE）
		const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
		const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
		const [REDIRECT_A] = CLIENT_A.redirectUris;
		const [REDIRECT_B] = CLIENT_B.redirectUris;

		const authorize = (
			params: Record<string, string>,
			headers: Record<string, string> = {},
		) =>
			app.inject({
				method: "GET",
				url: "/oidc/auth",
				headers: { host: HOST, ...headers },
				query: {
					response_type: "code",
					scope: "openid",
					code_challenge: CHALLENGE,
					code_challenge_method: "S256",
					state: "itest",
					...params,
				},
			});

		// 默认用不存在的授权码：client 认证过了是 invalid_grant，没过是 invalid_client
		const exchange = (opts: {
			clientId: string;
			secret: string;
			method: "post" | "basic";
			code?: string;
		}) => {
			const form = new URLSearchParams({
				grant_type: "authorization_code",
				code: opts.code ?? "itest-no-such-code",
				redirect_uri: REDIRECT_A,
				code_verifier: VERIFIER,
			});
			const headers: Record<string, string> = {
				host: HOST,
				"content-type": "application/x-www-form-urlencoded",
			};
			if (opts.method === "post") {
				form.set("client_id", opts.clientId);
				form.set("client_secret", opts.secret);
			} else {
				headers.authorization = `Basic ${Buffer.from(
					`${encodeURIComponent(opts.clientId)}:${encodeURIComponent(opts.secret)}`,
				).toString("base64")}`;
			}
			return app.inject({
				method: "POST",
				url: "/oidc/token",
				headers,
				payload: form.toString(),
			});
		};

		it("配置里的每个 client 都认得 —— 跳到 interaction", async () => {
			for (const [client_id, redirect_uri] of [
				[CLIENT_A.id, REDIRECT_A],
				[CLIENT_B.id, REDIRECT_B],
			] as const) {
				const res = await authorize({ client_id, redirect_uri });
				expect(res.statusCode).toBe(303);
				expect(res.headers.location).toContain("/oidc/interaction/");
			}
		});

		it("不认别的 client_id，包括钉钉 AppKey —— 动态注册是关掉的", async () => {
			for (const client_id of ["some-other-client", DINGTALK_APP_KEY]) {
				const res = await authorize({ client_id, redirect_uri: REDIRECT_A });
				expect(res.statusCode).toBe(400);
				expect(res.body).toContain("invalid_client");
			}
		});

		it("未登记、也没命中正则的地址拿不到授权码", async () => {
			const res = await authorize({
				client_id: CLIENT_A.id,
				redirect_uri: "https://evil.example.com/cb",
			});
			expect(res.statusCode).toBe(400);
			expect(res.body).toContain("redirect_uri");
		});

		it("回调只认本 client 登记的 —— B 的授权码不能交到 A 的地址", async () => {
			const res = await authorize({
				client_id: CLIENT_B.id,
				redirect_uri: REDIRECT_A,
			});
			expect(res.statusCode).toBe(400);
			expect(res.body).toContain("redirect_uri");
		});

		// 覆写的是 `Client.prototype.redirectUriAllowed`：上游改了判定入口这条先红
		it("正则回调：整串命中才放行，且只对登记它的 client 有效", async () => {
			const PREVIEW = "https://pr-42.preview.example.com/callback";
			const ok = await authorize({
				client_id: CLIENT_B.id,
				redirect_uri: PREVIEW,
			});
			expect(ok.statusCode).toBe(303);
			expect(ok.headers.location).toContain("/oidc/interaction/");

			for (const [client_id, redirect_uri] of [
				[CLIENT_B.id, "https://pr-42.preview.example.com.evil.io/callback"],
				[CLIENT_B.id, `${PREVIEW}/../../evil`],
				[CLIENT_B.id, PREVIEW.replace("https:", "http:")],
				[CLIENT_A.id, PREVIEW],
			] as const) {
				const res = await authorize({ client_id, redirect_uri });
				expect(res.statusCode).toBe(400);
				expect(res.body).toContain("redirect_uri");
			}
		});

		it("token 端点：只认本 client 的 secret", async () => {
			const res = await exchange({
				clientId: CLIENT_A.id,
				secret: CLIENT_B.secret,
				method: "post",
			});
			expect(res.json()).toMatchObject({ error: "invalid_client" });
		});

		// 绕过 zod 塞一个上游会拒的 client。断言 util.inspect：启动失败时打印的就是它
		it("启动时就过 oidc-provider 自己的 client 校验", async () => {
			const bad: IdpEnv = {
				...env,
				AUTH_JSON: [
					{ ...CLIENT_A, redirectUris: ["https://sso.example.com/cb#frag"] },
				],
			};
			const err = await createOidcProvider(deps, bad).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(Error);
			const printed = inspect(err);
			expect(printed).toContain("redirect_uris");
			expect(printed).not.toContain(CLIENT_A.secret.slice(0, 10));
		});

		// 上游开始区分这两种时这条先红
		it("token 端点：basic 与 post 两种出示方式都认", async () => {
			for (const client of [CLIENT_A, CLIENT_B]) {
				for (const method of ["post", "basic"] as const) {
					const res = await exchange({
						clientId: client.id,
						secret: client.secret,
						method,
					});
					expect(res.json()).toMatchObject({ error: "invalid_grant" });
				}
			}
		});

		describe("扫码登录与准入", () => {
			const UA = "itest-scan";
			const SCAN_MEMBER = member("itest.scan.member");
			const MEMBER_UNIONID = SCAN_MEMBER.unionid ?? "";
			/** 钉钉里有、同步结果里还没有：补同步时 `fetchOrg` 按 token 给出的那个人（见文件头） */
			const NEW_HIRE_UNIONID = `union-tok-${DINGTALK_APP_KEY}`;

			/** inject 不管 cookie：手动带，按名字存、不分 path */
			type Jar = Map<string, string>;
			const headersOf = (jar: Jar) => ({
				"user-agent": UA,
				cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
			});
			const send = (jar: Jar, url: string) =>
				app.inject({
					method: "GET",
					url,
					headers: { host: HOST, ...headersOf(jar) },
				});
			type Reply = Awaited<ReturnType<typeof send>>;
			const keep = (jar: Jar, res: Reply) => {
				for (const c of res.cookies) {
					if (c.value) jar.set(c.name, c.value);
					else jar.delete(c.name);
				}
			};
			const pathOf = (location: unknown) => {
				const u = new URL(String(location), `http://${HOST}`);
				return u.pathname + u.search;
			};

			/**
			 * 发起授权，断言被送去扫码（而不是直接拿到授权码）；跳过钉钉授权页，直接带授权码
			 * 回调，换出来的身份是 `unionId`
			 */
			async function scan(
				jar: Jar,
				unionId: string,
				scope = "openid",
			): Promise<Reply> {
				const start = await authorize(
					{ client_id: CLIENT_A.id, redirect_uri: REDIRECT_A, scope },
					headersOf(jar),
				);
				keep(jar, start);
				expect(start.statusCode).toBe(303);
				const interaction = pathOf(start.headers.location);
				expect(interaction).toMatch(/^\/oidc\/interaction\//);
				const uid = interaction.split("/").pop() ?? "";
				scannedUnionId = unionId;
				const cb = await send(
					jar,
					`/oidc/interaction/${uid}/callback?code=itest-code&state=${uid}`,
				);
				keep(jar, cb);
				return cb;
			}

			/** 断言这一跳回到了下游（而不是去交互），返回它带的 `code` 或 `error` */
			const landed = (jar: Jar, res: Reply): URLSearchParams => {
				keep(jar, res);
				expect(res.statusCode).toBe(303);
				const to = new URL(String(res.headers.location));
				expect(`${to.origin}${to.pathname}`).toBe(REDIRECT_A);
				return to.searchParams;
			};

			/** 回调放行之后走完 resume，返回发给下游的授权码 */
			async function resume(jar: Jar, cb: Reply): Promise<string> {
				expect(cb.statusCode).toBe(303);
				const res = await send(jar, pathOf(cb.headers.location));
				return landed(jar, res).get("code") ?? "";
			}

			/** 复用会话的静默授权（`prompt=none`）：要任何交互都会带着 `error` 回来 */
			async function silent(
				jar: Jar,
				scope = "openid",
			): Promise<URLSearchParams> {
				const res = await authorize(
					{
						client_id: CLIENT_A.id,
						redirect_uri: REDIRECT_A,
						prompt: "none",
						scope,
					},
					headersOf(jar),
				);
				return landed(jar, res);
			}

			const userinfo = (accessToken: string) =>
				app.inject({
					method: "GET",
					url: "/oidc/me",
					headers: { host: HOST, authorization: `Bearer ${accessToken}` },
				});

			/** 拿授权码换 token，返回下游看到的两份 claim */
			async function redeem(code: string | null) {
				const res = await exchange({
					clientId: CLIENT_A.id,
					secret: CLIENT_A.secret,
					method: "post",
					code: code ?? "",
				});
				expect(res.statusCode).toBe(200);
				const body = res.json() as {
					id_token: string;
					access_token: string;
					scope: string;
				};
				return {
					scope: body.scope,
					accessToken: body.access_token,
					idToken: decodeJwt(body.id_token),
					me: (await userinfo(body.access_token)).json(),
				};
			}

			const auditRows = () =>
				deps.db.select().from(auditLogs).where(eq(auditLogs.userAgent, UA));

			async function cleanup() {
				await resetOwnSync();
				await deps.db.delete(auditLogs).where(eq(auditLogs.userAgent, UA));
			}

			beforeEach(async () => {
				await cleanup();
				vi.mocked(checkEmployment).mockClear();
				vi.mocked(fetchOrg).mockClear();
				employment = "employee";
				await seedOrgSync(deps.db, DINGTALK_APP_KEY, fetchedOrg([SCAN_MEMBER]));
			});
			afterAll(cleanup);

			it("员工走完全程：回调与 resume 各实时校验一次，token 与 userinfo 不再问钉钉", async () => {
				const jar: Jar = new Map();
				const { me } = await redeem(
					await resume(jar, await scan(jar, MEMBER_UNIONID)),
				);
				expect(me).toMatchObject({ sub: MEMBER_UNIONID });

				// ⚠️ 升级 oidc-provider 的哨兵（`~/oidc/account` 只在 token 为空时实时校验）：少一次 =
				// 复用会话不再实时校验，多了 = token 端点或 userinfo 也在外呼
				expect(checkEmployment).toHaveBeenCalledTimes(2);
				expect(await auditRows()).toEqual([
					expect.objectContaining({
						action: AUDIT_ACTIONS.authLogin,
						status: "success",
						actorId: MEMBER_UNIONID,
					}),
				]);
			});

			it("钉钉说不是员工 → 403，审计写明原因，不补同步", async () => {
				employment = "not_employee";
				await passCooldown(deps.db);

				const cb = await scan(new Map(), MEMBER_UNIONID);

				expect(cb.statusCode).toBe(403);
				expect(fetchOrg).not.toHaveBeenCalled();
				const rows = await auditRows();
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({
					action: AUDIT_ACTIONS.authReject,
					actorId: MEMBER_UNIONID,
				});
				expect(rows[0]?.details?.summary).toContain("不是本企业内部员工");
			});

			// ⚠️ 复用会话不经回调：离职当下就要拦住，且不能是 500
			it("复用会话时钉钉说已不是员工 → 不发授权码、回到扫码，再扫是 403", async () => {
				const jar: Jar = new Map();
				await resume(jar, await scan(jar, MEMBER_UNIONID));

				employment = "not_employee";
				expect((await scan(jar, MEMBER_UNIONID)).statusCode).toBe(403);
			});

			// 静默认证的下游只在 login_required 时转交互登录
			it("复用会话、prompt=none、钉钉说已不是员工 → login_required", async () => {
				const jar: Jar = new Map();
				await resume(jar, await scan(jar, MEMBER_UNIONID));

				employment = "not_employee";
				expect((await silent(jar)).get("error")).toBe("login_required");
			});

			it("钉钉确认是员工、同步结果里没有（新人）→ 补同步后登录，多一条 sync.trigger", async () => {
				await passCooldown(deps.db);
				const jar: Jar = new Map();

				await resume(jar, await scan(jar, NEW_HIRE_UNIONID));

				expect(fetchOrg).toHaveBeenCalledTimes(1);
				const rows = await auditRows();
				expect(rows.map((r) => r.action).sort()).toEqual(
					[AUDIT_ACTIONS.authLogin, AUDIT_ACTIONS.syncTrigger].sort(),
				);
				expect(
					rows.find((r) => r.action === AUDIT_ACTIONS.syncTrigger),
				).toMatchObject({
					status: "success",
					actorType: "dingtalk",
					actorId: NEW_HIRE_UNIONID,
					targetId: DINGTALK_APP_KEY,
					details: { summary: SYNC_TRIGGER_SUMMARY.refreshed },
				});
			});

			describe("可选 scope departments → dept_ids", () => {
				const BASE = "openid profile email";
				const WITH_DEPTS = `${BASE} departments`;
				const NO_DEPT = member("itest.scan.nodept");
				const NO_DEPT_UNIONID = NO_DEPT.unionid ?? "";
				/** 直属 30、9（按字符串排序会错）；7 是 9 的上级，不该出现 */
				const ORG: FetchedOrg = {
					departments: [
						ROOT_DEPT,
						{ id: 7, parentId: 1, name: "中心", ancestorIds: [1] },
						{ id: 9, parentId: 7, name: "甲组", ancestorIds: [1, 7] },
						{ id: 30, parentId: 1, name: "乙部", ancestorIds: [1] },
					],
					membersByDept: [
						{ deptId: 30, members: [SCAN_MEMBER] },
						{ deptId: 9, members: [SCAN_MEMBER] },
						// 不在部门列表里的部门：这个人落库后没有任何部门
						{ deptId: 404, members: [NO_DEPT] },
					],
				};
				const DEPT_IDS = [9, 30];

				beforeEach(() => seedOrgSync(deps.db, DINGTALK_APP_KEY, ORG));

				it("请求了：id_token 与 userinfo 都带直属部门，升序、不含上级", async () => {
					const jar: Jar = new Map();
					const r = await redeem(
						await resume(jar, await scan(jar, MEMBER_UNIONID, WITH_DEPTS)),
					);

					expect(r.scope).toBe(WITH_DEPTS);
					expect(r.idToken.dept_ids).toEqual(DEPT_IDS);
					expect(r.me.dept_ids).toEqual(DEPT_IDS);
				});

				it("请求了、这个人没有部门：给 [] 而不是不出现", async () => {
					const jar: Jar = new Map();
					const r = await redeem(
						await resume(jar, await scan(jar, NO_DEPT_UNIONID, WITH_DEPTS)),
					);

					expect(r.idToken.dept_ids).toEqual([]);
					expect(r.me.dept_ids).toEqual([]);
				});

				// 整份比对：多一个键、少一个键都红
				it("只请求 openid profile email：两份输出里没有 dept_ids，也没有别的变化", async () => {
					const jar: Jar = new Map();
					const r = await redeem(
						await resume(jar, await scan(jar, MEMBER_UNIONID, BASE)),
					);

					const claims = {
						sub: MEMBER_UNIONID,
						name: SCAN_MEMBER.name,
						preferred_username: "itest.scan.member",
						email: SCAN_MEMBER.org_email,
						email_verified: true,
					};
					expect(r.scope).toBe(BASE);
					expect(r.me).toEqual(claims);
					expect(r.idToken).toEqual({
						...claims,
						iss: ISSUER,
						aud: CLIENT_A.id,
						iat: expect.any(Number),
						exp: expect.any(Number),
					});
				});

				// ⚠️ `oidc/provider.ts` 的 loadExistingGrant 的哨兵
				it("复用以前没请求过它的会话：不出任何交互，照样拿到 dept_ids", async () => {
					const jar: Jar = new Map();
					await resume(jar, await scan(jar, MEMBER_UNIONID, BASE));

					const to = await silent(jar, WITH_DEPTS);

					expect(to.get("error")).toBeNull();
					const r = await redeem(to.get("code"));
					expect(r.idToken.dept_ids).toEqual(DEPT_IDS);
					expect(r.me.dept_ids).toEqual(DEPT_IDS);
				});

				// grant 是累加的，给不给要看这一次请求了什么
				it("会话里授予过、这一次没请求：不带 dept_ids", async () => {
					const jar: Jar = new Map();
					await resume(jar, await scan(jar, MEMBER_UNIONID, WITH_DEPTS));

					const r = await redeem((await silent(jar, BASE)).get("code"));

					expect(r.scope).toBe(BASE);
					expect(r.idToken).not.toHaveProperty("dept_ids");
					expect(r.me).not.toHaveProperty("dept_ids");
				});

				it("部门变了：同步之后再登录就是新值", async () => {
					const jar: Jar = new Map();
					await resume(jar, await scan(jar, MEMBER_UNIONID, WITH_DEPTS));
					await seedOrgSync(deps.db, DINGTALK_APP_KEY, {
						...ORG,
						membersByDept: [{ deptId: 7, members: [SCAN_MEMBER] }],
					});

					const r = await redeem((await silent(jar, WITH_DEPTS)).get("code"));

					expect(r.idToken.dept_ids).toEqual([7]);
				});

				it("离职的人：请求了它也不准入 —— 静默授权、旧 access_token、重新扫码都拒", async () => {
					const jar: Jar = new Map();
					const { accessToken } = await redeem(
						await resume(jar, await scan(jar, MEMBER_UNIONID, WITH_DEPTS)),
					);

					employment = "not_employee";
					await seedOrgSync(deps.db, DINGTALK_APP_KEY, {
						...ORG,
						membersByDept: [{ deptId: 9, members: [NO_DEPT] }],
					});

					const to = await silent(jar, WITH_DEPTS);
					expect(to.get("error")).toBe("login_required");
					expect((await userinfo(accessToken)).statusCode).toBe(401);
					const cb = await scan(jar, MEMBER_UNIONID, WITH_DEPTS);
					expect(cb.statusCode).toBe(403);
				});
			});
		});
	});

	it("JWKS 端点只暴露公钥，绝不能泄露私钥参数", async () => {
		const res = await app.inject({ method: "GET", url: "/oidc/jwks" });
		expect(res.statusCode).toBe(200);
		const jwks = res.json() as { keys: Record<string, unknown>[] };
		expect(jwks.keys.length).toBeGreaterThan(0);
		for (const key of jwks.keys) {
			expect(key.d).toBeUndefined();
			expect(key.p).toBeUndefined();
			expect(key.q).toBeUndefined();
		}
	});

	it("Koa 的 error 事件由我们接管：不装默认处理器、不走 console.error", async () => {
		const p = await createOidcProvider(deps, env);
		const emitter = p as unknown as EventEmitter;
		p.callback();
		expect(emitter.listeners("error")).toHaveLength(1);
		expect(emitter.listeners("error")).not.toContain(p.onerror);

		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			emitter.emit("error", new Error("itest"), undefined);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it("伪造的 interaction uid 返回 400 错误页", async () => {
		// 同时钉住 mount.ts 的豁免：失效的话是 provider 的 404
		const res = await app.inject({
			method: "GET",
			url: "/oidc/interaction/fake-uid",
		});
		expect(res.statusCode).toBe(400);
	});

	it("伪造的回调被拒并进审计：actor 为空，不带授权码", async () => {
		const UA = "itest-interaction-callback";
		const CODE = "itest-dingtalk-code";
		try {
			const res = await app.inject({
				method: "GET",
				url: `/oidc/interaction/fake-uid/callback?code=${CODE}&state=fake-uid`,
				headers: { host: HOST, "user-agent": UA },
			});
			expect(res.statusCode).toBe(400);

			const rows = await deps.db
				.select()
				.from(auditLogs)
				.where(eq(auditLogs.userAgent, UA));
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				action: AUDIT_ACTIONS.authReject,
				status: "failure",
				actorType: "dingtalk",
				actorId: null,
				path: "/oidc/interaction/fake-uid/callback",
			});
			expect(JSON.stringify(rows[0])).not.toContain(CODE);
		} finally {
			await deps.db.delete(auditLogs).where(eq(auditLogs.userAgent, UA));
		}
	});

	it("未知路径返回 404 且不是被 provider 吞掉的那种", async () => {
		const res = await app.inject({ method: "GET", url: "/not-a-route" });
		expect(res.statusCode).toBe(404);
	});

	describe("REST 面（API key + 自有应用的组织同步）", () => {
		const basic = (id: string, secret: string) =>
			`Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
		const bearer = (key: string) => `Bearer ${key}`;
		const AS_REST = bearer(KEY_HR.key);
		// id 对、secret 错：末位换一个字符
		const WRONG_KEY = `${KEY_HR.key.slice(0, -1)}${KEY_HR.key.endsWith("A") ? "B" : "A"}`;

		// 审计行按 UA 清理：没带凭证的请求 actor_id 为空，按 key 清不掉
		const UA = "itest-rest";

		const call = (
			method: "GET" | "POST",
			url: string,
			authorization?: string,
		) =>
			app.inject({
				method,
				url,
				headers: {
					host: HOST,
					"user-agent": UA,
					...(authorization ? { authorization } : {}),
				},
			});

		async function cleanup() {
			await resetOwnSync();
			await deps.db.delete(auditLogs).where(eq(auditLogs.userAgent, UA));
		}

		beforeAll(cleanup);
		afterAll(cleanup);

		it.each([
			["没带凭证", undefined],
			["key 错（id 对）", bearer(WRONG_KEY)],
			["未知 id", bearer(KEY_HR.key.replace(KEY_HR.id, "00000000"))],
			["key 放在 Basic 里", basic(KEY_HR.id, KEY_HR.key)],
			["OIDC client 凭证", basic(CLIENT_A.id, CLIENT_A.secret)],
			["钉钉 AppKey/Secret", basic(DINGTALK_APP_KEY, "x")],
		])("%s → 同一个不说原因的 401，且不外呼", async (_, authorization) => {
			const calls = vi.mocked(fetchAccessToken).mock.calls.length;
			const res = await call("GET", "/api/v1/org/users", authorization);

			expect(res.statusCode).toBe(401);
			expect(res.json()).toEqual({
				error: { code: "unauthorized", message: "无效的凭证" },
			});
			expect(res.headers["www-authenticate"]).toContain("Bearer");
			expect(vi.mocked(fetchAccessToken).mock.calls.length).toBe(calls);
		});

		it("鉴权失败也进审计：记来件声称的 key id，key 一个字节都不进", async () => {
			await call("GET", "/api/v1/org/departments", bearer(WRONG_KEY));

			const rows = await vi.waitFor(async () => {
				const rows = await deps.db
					.select()
					.from(auditLogs)
					.where(
						and(eq(auditLogs.actorId, KEY_HR.id), eq(auditLogs.userAgent, UA)),
					);
				expect(rows.length).toBeGreaterThan(0);
				return rows;
			});
			expect(
				rows.every((r) => r.status === "failure" && r.actorType === "api_key"),
			).toBe(true);
			expect(JSON.stringify(rows)).not.toContain(WRONG_KEY.slice(13));
		});

		it("格式不对的 Bearer → 401，审计照样记一条（actor 为空）", async () => {
			const res = await call("GET", "/api/v1/sync", bearer("k".repeat(300)));
			expect(res.statusCode).toBe(401);

			await vi.waitFor(async () => {
				const rows = await deps.db
					.select()
					.from(auditLogs)
					.where(eq(auditLogs.userAgent, UA));
				expect(
					rows.filter((r) => r.action === AUDIT_ACTIONS.syncStatus),
				).toMatchObject([{ status: "failure", actorId: null }]);
			});
		});

		it("每把 key 都读到自有应用的组织数据，响应带 fetchedAt，审计记 key 的 id 与 name", async () => {
			await resetOwnSync();
			for (const { key } of [KEY_HR, KEY_BI]) {
				const res = await call("GET", "/api/v1/org/users", bearer(key));

				expect(res.statusCode).toBe(200);
				const body = res.json() as {
					users: Array<{ dingtalk: { unionid: string } }>;
					fetchedAt: string;
				};
				expect(body.users.map((u) => u.dingtalk.unionid)).toEqual([
					`union-tok-${DINGTALK_APP_KEY}`,
				]);
				expect(Number.isNaN(Date.parse(body.fetchedAt))).toBe(false);
			}
			expect(vi.mocked(fetchOrg)).toHaveBeenLastCalledWith(
				`tok-${DINGTALK_APP_KEY}`,
			);

			// 审计在 onResponse 里写，响应到手时未必已落库
			await vi.waitFor(async () => {
				const rows = await deps.db
					.select()
					.from(auditLogs)
					.where(eq(auditLogs.actorId, KEY_HR.id));
				expect(rows).toContainEqual(
					expect.objectContaining({
						action: AUDIT_ACTIONS.orgListUsers,
						status: "success",
						actorType: "api_key",
						actorName: KEY_HR.entry.name,
					}),
				);
			});
		});

		it("GET /api/v1/sync 报自有应用的同步状态，不暴露钉钉 AppKey", async () => {
			const res = await call("GET", "/api/v1/sync", AS_REST);

			expect(res.statusCode).toBe(200);
			expect(res.json()).toMatchObject({
				state: "ok",
				syncing: false,
				userCount: 1,
			});
			expect(res.json()).not.toHaveProperty("appKey");
			expect(res.body).not.toContain(DINGTALK_APP_KEY);
		});

		it("GET /api/v2/directory 与 .ldif：同一份条目的两种编码，baseDn 未配时取默认，审计各记一条", async () => {
			const res = await call("GET", "/api/v2/directory", AS_REST);
			expect(res.statusCode).toBe(200);
			const body = res.json() as OrgApiDirectoryResponse;
			const person = `dingtalkUnionId=union-tok-${DINGTALK_APP_KEY},ou=people,dc=dingorg`;
			expect(body.baseDn).toBe("dc=dingorg");
			expect(body.entries.map((e) => e.dn)).toEqual([
				"ou=people,dc=dingorg",
				"ou=groups,dc=dingorg",
				person,
				"dingtalkDeptId=1,ou=groups,dc=dingorg",
			]);
			expect(body.total).toBe(4);
			expect(body.entries[3]?.attributes.member).toEqual([person]);
			expect(Number.isNaN(Date.parse(body.fetchedAt))).toBe(false);

			const ldif = await call("GET", "/api/v2/directory.ldif", AS_REST);
			expect(ldif.statusCode).toBe(200);
			expect(ldif.headers["content-type"]).toBe("text/plain; charset=utf-8");
			expect(ldif.body.startsWith("version: 1\n# baseDn: dc=dingorg\n")).toBe(
				true,
			);
			expect([...ldif.body.matchAll(/^dn: (.*)$/gm)].map((m) => m[1])).toEqual(
				body.entries.map((e) => e.dn),
			);

			await vi.waitFor(async () => {
				const rows = await deps.db
					.select()
					.from(auditLogs)
					.where(eq(auditLogs.userAgent, UA));
				for (const action of [
					AUDIT_ACTIONS.orgReadDirectory,
					AUDIT_ACTIONS.orgReadDirectoryLdif,
				]) {
					expect(rows).toContainEqual(
						expect.objectContaining({
							action,
							status: "success",
							actorType: "api_key",
							actorId: KEY_HR.id,
							targetType: "org",
							details: { summary: "读取目录（1 人、1 个部门）" },
						}),
					);
				}
			});
		});

		it.each(["/api/v2/directory", "/api/v2/directory.ldif"])(
			"%s 走同一个 guard：没带凭证是不说原因的 401",
			async (path) => {
				const res = await call("GET", path);
				expect(res.statusCode).toBe(401);
				expect(res.json()).toEqual({
					error: { code: "unauthorized", message: "无效的凭证" },
				});
			},
		);

		// 下面两条是 guard 错误翻译仅有的哨兵
		it("钉钉报错 → 502 且带 errcode；状态端点讲原因", async () => {
			await resetOwnSync();
			orgFailure = "ip-blocked";
			const res = await call("GET", "/api/v1/org/users", AS_REST);

			expect(res.statusCode).toBe(502);
			expect(res.json()).toMatchObject({
				error: { code: "dingtalk_error", dingtalk: { errcode: 60020 } },
			});
			expect((await call("GET", "/api/v1/sync", AS_REST)).json()).toMatchObject(
				{ state: "never", error: "ip 不在白名单（60020）" },
			);
		});

		it("刚失败过、又从没成功过 → 503 + Retry-After，带上次的原因，不再外呼", async () => {
			const calls = vi.mocked(fetchOrg).mock.calls.length;
			const res = await call("GET", "/api/v1/org/users", AS_REST);

			expect(res.statusCode).toBe(503);
			expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
			expect(res.json()).toMatchObject({
				error: { code: "not_synced" },
			});
			expect(res.body).toContain("60020");
			expect(vi.mocked(fetchOrg).mock.calls.length).toBe(calls);
		});

		// 自有凭证在服务端：它的 token 失败是服务端的故障，不是调用方的 401
		it("钉钉 token 申请失败 → 502 而不是 401，原因进状态端点", async () => {
			await resetOwnSync();
			tokenError = new DingtalkError("应用凭证无效", { errcode: 40089 });
			const res = await call("POST", "/api/v1/sync", AS_REST);

			expect(res.statusCode).toBe(502);
			expect(res.json()).toMatchObject({
				error: { code: "dingtalk_error", dingtalk: { errcode: 40089 } },
			});
			expect((await call("GET", "/api/v1/sync", AS_REST)).json()).toMatchObject(
				{ state: "never", error: "应用凭证无效（40089）" },
			);
		});

		it("非钉钉的错 → 500 不回显 message，失败照样进审计；状态端点也不回显", async () => {
			await resetOwnSync();
			orgFailure = "internal";
			const res = await call("POST", "/api/v1/sync", AS_REST);

			expect(res.statusCode).toBe(500);
			expect(res.json()).toEqual({
				error: { code: "internal_error", message: "Internal Server Error" },
			});
			expect(res.body).not.toContain("secret_table");

			await vi.waitFor(async () => {
				const rows = await deps.db
					.select()
					.from(auditLogs)
					.where(
						and(
							eq(auditLogs.actorId, KEY_HR.id),
							eq(auditLogs.action, AUDIT_ACTIONS.syncTrigger),
						),
					);
				expect(rows).toContainEqual(
					expect.objectContaining({
						status: "failure",
						targetId: DINGTALK_APP_KEY,
						details: { summary: SYNC_TRIGGER_SUMMARY.failed },
					}),
				);
			});

			const status = await call("GET", "/api/v1/sync", AS_REST);
			expect(status.json()).toMatchObject({
				state: "never",
				error: "内部错误",
			});
			expect(status.body).not.toContain("secret_table");
		});

		// 跨副本的租约：别处在拉时这里不外呼
		it("别处正在同步、又从没同步过 → 503 + Retry-After，不外呼", async () => {
			await resetOwnSync();
			await holdLease(deps.db, DINGTALK_APP_KEY, 60_000);
			const calls = vi.mocked(fetchOrg).mock.calls.length;

			const res = await call("GET", "/api/v1/org/users", AS_REST);

			expect(res.statusCode).toBe(503);
			expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
			expect(res.json()).toMatchObject({ error: { code: "not_synced" } });
			expect(vi.mocked(fetchOrg).mock.calls.length).toBe(calls);
			expect((await call("GET", "/api/v1/sync", AS_REST)).json()).toMatchObject(
				{ state: "never", syncing: true },
			);
		});

		it("有数据时撞上别处正在同步：POST 立即返回 refreshed:false、syncing:true", async () => {
			await resetOwnSync();
			expect((await call("POST", "/api/v1/sync", AS_REST)).statusCode).toBe(
				200,
			);
			// 冷却过了、租约在别人手里
			await ageOrgSync(deps.db, 2 * 60_000);
			await holdLease(deps.db, DINGTALK_APP_KEY, 60_000);
			const calls = vi.mocked(fetchOrg).mock.calls.length;

			const res = await call("POST", "/api/v1/sync", AS_REST);

			expect(res.statusCode).toBe(200);
			expect(res.json()).toMatchObject({
				refreshed: false,
				syncing: true,
				state: "ok",
			});
			expect(vi.mocked(fetchOrg).mock.calls.length).toBe(calls);
			await resetOwnSync();
		});
	});
});
