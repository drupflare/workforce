import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthError, UsageError } from '../../../src/client/errors.js';
import { HOST_SCRIPT } from '../../../src/lease/host.js';
import {
	leaseLoader,
	type LeaseBinding,
	type LeaseDeploy,
	type LeaseOptions
} from '../../../src/lease/loader.js';

type HostEnv = Record<string, unknown>;

interface HostModule {
	default: { fetch(request: Request, env: HostEnv): Promise<Response> };
}

let host: HostModule;

beforeAll(async () => {
	const dir = await mkdtemp(join(tmpdir(), 'lease-host-'));
	const file = join(dir, 'host.mjs');
	await writeFile(file, HOST_SCRIPT);
	host = (await import(pathToFileURL(file).href)) as HostModule;
});

// the host reads the real clock, so the caller's clock starts from it too
const NOW = Date.now();
const TTL = 600;
const TOKEN = 'a'.repeat(64);

interface Seen {
	options: Record<string, unknown>;
}

type Reply = (request: Request) => Promise<Response>;

function fakeLoader(seen: Seen[], reply: Reply = async () => new Response('ok')) {
	return {
		load(options: Record<string, unknown>) {
			seen.push({ options });
			return { getEntrypoint: () => ({ fetch: (request: Request) => reply(request) }) };
		}
	};
}

interface Rig {
	puts: { name: string; script: string; bindings: LeaseBinding[] }[];
	removed: string[];
	seen: Seen[];
	deploy: LeaseDeploy;
}

/** a deploy seam that records every write, and serves the host back to the stubbed fetch */
function rigFor(options: { existing?: string[]; reply?: Reply } = {}): Rig {
	const seen: Seen[] = [];
	const loader = fakeLoader(seen, options.reply);
	const envs = new Map<string, HostEnv>();
	const rig: Rig = {
		puts: [],
		removed: [],
		seen,
		deploy: {
			async put(name, script, bindings) {
				rig.puts.push({ name, script, bindings });
				const env: HostEnv = {};
				for (const binding of bindings) {
					if (binding.type === 'worker_loader') env[binding.name] = loader;
					else if ('text' in binding) env[binding.name] = binding.text;
				}
				envs.set(name, env);
				return { url: `https://${name}.example.test` };
			},
			async remove(name) {
				rig.removed.push(name);
			},
			async list(prefix) {
				return (options.existing ?? []).filter((n) => n.startsWith(prefix));
			}
		}
	};
	vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const name = new URL(request.url).hostname.split('.')[0] as string;
		return host.default.fetch(request, envs.get(name) ?? {});
	});
	return rig;
}

function options(rig: Rig, overrides: Partial<LeaseOptions> = {}): LeaseOptions {
	return {
		account: 'self',
		ttlSeconds: TTL,
		plan: 'paid',
		deploy: rig.deploy,
		now: () => NOW,
		...overrides
	};
}

const base = {
	mainModule: 'index.js',
	modules: { 'index.js': 'export default {}' }
};

describe('leaseLoader', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('refuses a Free account before any write', async () => {
		const rig = rigFor();
		await expect(leaseLoader(options(rig, { plan: 'free' }))).rejects.toThrow(/Workers Paid/);
		expect(rig.puts).toHaveLength(0);
	});

	it('refuses a ttl that is not a positive whole number of seconds', async () => {
		const rig = rigFor();
		for (const ttlSeconds of [0, -1, 1.5, Number.NaN]) {
			await expect(leaseLoader(options(rig, { ttlSeconds }))).rejects.toThrow(UsageError);
		}
		expect(rig.puts).toHaveLength(0);
	});

	it('deploys a host holding the loader, a token and an expiry, and nothing else', async () => {
		const rig = rigFor();
		await leaseLoader(options(rig));
		const [put] = rig.puts;
		expect(put?.name).toMatch(/^buildsmith-tmp-[0-9a-z]+-[0-9a-f]{8}$/);
		expect(put?.script).toBe(HOST_SCRIPT);
		expect(put?.bindings).toEqual([
			{ type: 'worker_loader', name: 'LOADER' },
			{
				type: 'secret_text',
				name: 'LEASE_TOKEN',
				text: expect.stringMatching(/^[0-9a-f]{64}$/)
			},
			{ type: 'plain_text', name: 'LEASE_EXPIRES_AT', text: String(NOW + TTL * 1000) }
		]);
	});

	it('keeps the path of a URL that is not an origin when it appends /run', async () => {
		const requests: string[] = [];
		const deploy: LeaseDeploy = {
			async put(name) {
				return { url: `https://dispatch.example.test/lease/${name}` };
			},
			async remove() {},
			async list() {
				return [];
			}
		};
		vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
			requests.push(new Request(input).url);
			return Response.json(
				{ refused: 'the lease token is missing or wrong' },
				{ status: 401 }
			);
		});
		const lease = await leaseLoader({
			account: 'managed',
			ttlSeconds: TTL,
			plan: 'paid',
			deploy,
			now: () => NOW
		});
		await expect(
			lease.loader
				.load(base)
				.getEntrypoint()
				.fetch(new Request('https://buildsmith.example.test/'))
		).rejects.toThrow(AuthError);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatch(
			/^https:\/\/dispatch\.example\.test\/lease\/buildsmith-tmp-[0-9a-z]+-[0-9a-f]{8}\/run$/
		);
	});

	it('sweeps expired buildsmith-tmp hosts before it deploys and leaves live ones alone', async () => {
		const expired = `buildsmith-tmp-${(NOW - 1).toString(36)}-0123abcd`;
		const live = `buildsmith-tmp-${(NOW + 10_000_000).toString(36)}-89abcdef`;
		const rig = rigFor({ existing: [expired, live, 'some-other-worker'] });
		await leaseLoader(options(rig));
		expect(rig.removed).toEqual([expired]);
	});

	it('refuses a load that asks for an outbound route, host bindings or no entry module', async () => {
		const rig = rigFor();
		const lease = await leaseLoader(options(rig));
		expect(() => lease.loader.load({ ...base, globalOutbound: {} } as never)).toThrow(
			/globalOutbound must stay null/
		);
		expect(() => lease.loader.load({ ...base, env: { SECRET: 'x' } } as never)).toThrow(
			/host bindings/
		);
		expect(() => lease.loader.load({ mainModule: '', modules: {} } as never)).toThrow(
			UsageError
		);
	});

	it('runs the loaded Worker with an empty env and a null outbound route', async () => {
		const rig = rigFor({
			reply: async (request) =>
				new Response(
					`${request.method} ${new URL(request.url).pathname} ${await request.text()}`,
					{
						status: 201,
						headers: { 'x-from': 'worker' }
					}
				)
		});
		const lease = await leaseLoader(options(rig));
		const response = await lease.loader
			.load({ ...base, compatibilityDate: '2026-12-01', limits: { cpuMs: 50 } })
			.getEntrypoint()
			.fetch(
				new Request('https://buildsmith.example.test/job', {
					method: 'POST',
					body: 'hello'
				})
			);
		expect(response.status).toBe(201);
		expect(response.headers.get('x-from')).toBe('worker');
		expect(await response.text()).toBe('POST /job hello');
		expect(rig.seen[0]?.options).toEqual({
			mainModule: 'index.js',
			modules: base.modules,
			compatibilityDate: '2026-12-01',
			limits: { cpuMs: 50 },
			env: {},
			globalOutbound: null
		});
	});

	// JSON turns an ArrayBuffer into {}, so an image or a wasm module would arrive empty
	it('carries data and wasm modules as their bytes', async () => {
		const rig = rigFor();
		const lease = await leaseLoader(options(rig));
		const data = new Uint8Array([0, 255, 7, 128]);
		const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
		await lease.loader
			.load({
				mainModule: 'index.js',
				modules: {
					...base.modules,
					'logo.png': { data: data.buffer },
					'lib.wasm': { wasm }
				}
			})
			.getEntrypoint()
			.fetch(new Request('https://buildsmith.example.test/job'));
		const seen = rig.seen[0]?.options.modules as Record<
			string,
			{ data?: ArrayBuffer; wasm?: ArrayBuffer }
		>;
		expect(new Uint8Array(seen['logo.png']!.data!)).toEqual(data);
		expect(new Uint8Array(seen['lib.wasm']!.wasm!)).toEqual(wasm);
	});

	it('carries a binary body and a binary response unchanged', async () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
		const rig = rigFor({
			reply: async (request) =>
				new Response(new Uint8Array(await request.arrayBuffer()).reverse())
		});
		const lease = await leaseLoader(options(rig));
		const response = await lease.loader
			.load(base)
			.getEntrypoint()
			.fetch(new Request('https://buildsmith.example.test/', { method: 'PUT', body: bytes }));
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes.slice().reverse());
	});

	it('removes the host on dispose, once, and refuses a load after it', async () => {
		const rig = rigFor();
		const lease = await leaseLoader(options(rig));
		await lease.dispose();
		await lease.dispose();
		expect(rig.removed).toEqual([rig.puts[0]?.name]);
		expect(() => lease.loader.load(base)).toThrow(/disposed/);
	});

	it('refuses a load once the lease has run out, without calling the host', async () => {
		const rig = rigFor();
		let clock = NOW;
		const lease = await leaseLoader(options(rig, { now: () => clock }));
		clock = NOW + TTL * 1000;
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		await expect(
			lease.loader
				.load(base)
				.getEntrypoint()
				.fetch(new Request('https://buildsmith.example.test/'))
		).rejects.toThrow(AuthError);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('forwards only the default entrypoint', async () => {
		const rig = rigFor();
		const lease = await leaseLoader(options(rig));
		expect(() => lease.loader.load(base).getEntrypoint('admin')).toThrow(UsageError);
	});
});

describe('host Worker', () => {
	const run = (
		env: HostEnv,
		body: unknown,
		headers: Record<string, string> = { 'x-lease-token': TOKEN }
	): Promise<Response> =>
		host.default.fetch(
			new Request('https://host.example.test/run', {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...headers },
				body: JSON.stringify(body)
			}),
			env
		);

	const liveEnv = (loader: unknown, overrides: HostEnv = {}): HostEnv => ({
		LOADER: loader,
		LEASE_TOKEN: TOKEN,
		LEASE_EXPIRES_AT: String(Date.now() + 60_000),
		...overrides
	});

	const request = {
		load: base,
		request: { method: 'GET', url: 'https://buildsmith.example.test/', headers: [], body: null }
	};

	it('refuses a request with no token or the wrong one', async () => {
		const env = liveEnv(fakeLoader([]));
		expect((await run(env, request, {})).status).toBe(401);
		expect((await run(env, request, { 'x-lease-token': 'b'.repeat(64) })).status).toBe(401);
	});

	it('refuses every request past the expiry', async () => {
		const env = liveEnv(fakeLoader([]), { LEASE_EXPIRES_AT: String(Date.now() - 1) });
		expect((await run(env, request)).status).toBe(410);
	});

	it('answers only POST /run', async () => {
		const env = liveEnv(fakeLoader([]));
		const response = await host.default.fetch(
			new Request('https://host.example.test/other', {
				headers: { 'x-lease-token': TOKEN }
			}),
			env
		);
		expect(response.status).toBe(404);
	});

	it('refuses an outbound route other than null', async () => {
		const env = liveEnv(fakeLoader([]));
		const response = await run(env, {
			...request,
			load: { ...base, globalOutbound: { service: 'gateway' } }
		});
		expect(response.status).toBe(403);
	});

	it('refuses an env, so no host binding can reach the loaded Worker', async () => {
		const seen: Seen[] = [];
		const env = liveEnv(fakeLoader(seen));
		const response = await run(env, { ...request, load: { ...base, env: { LOADER: 'x' } } });
		expect(response.status).toBe(403);
		expect(seen).toHaveLength(0);
	});

	it('refuses a body that is not JSON', async () => {
		const env = liveEnv(fakeLoader([]));
		const response = await host.default.fetch(
			new Request('https://host.example.test/run', {
				method: 'POST',
				headers: { 'x-lease-token': TOKEN },
				body: 'not json'
			}),
			env
		);
		expect(response.status).toBe(400);
	});

	it('loads with an empty env and a null outbound route, and reports a loaded failure as 502', async () => {
		const seen: Seen[] = [];
		const throwing = {
			load(options: Record<string, unknown>) {
				seen.push({ options });
				return {
					getEntrypoint: () => ({
						fetch: async () => {
							throw new Error('boom');
						}
					})
				};
			}
		};
		const response = await run(liveEnv(throwing), request);
		expect(response.status).toBe(502);
		expect(seen[0]?.options).toMatchObject({ env: {}, globalOutbound: null });
	});
});
