/**
 * A lease on the Worker Loader binding, for running project code in a Dynamic Worker from a machine
 * that holds no binding of its own.
 *
 * A lease deploys a host Worker that holds the binding and forwards one request at a time into a fresh
 * isolate. The caller keeps the lease token, and the host accepts nothing without it. Where the host
 * lives is the deploy seam's call (an ordinary script, or a user Worker in a dispatch namespace behind a
 * dispatcher); the seam returns the URL that reaches it.
 */

import { AuthError, TransportError, UsageError } from '../client/errors.js';
import { HOST_SCRIPT } from './host.js';

export type LeaseAccount = 'self' | 'managed';
export type LeasePlan = 'free' | 'paid';

export type LeaseBinding =
	| { type: 'worker_loader'; name: string }
	| { type: 'secret_text'; name: string; text: string }
	| { type: 'plain_text'; name: string; text: string };

/** the account writes, which the caller may do itself; a lease does no account call of its own */
export interface LeaseDeploy {
	/** writes the host and returns the URL that reaches it, whatever placement the seam chose */
	put(name: string, script: string, bindings: LeaseBinding[]): Promise<{ url: string }>;
	remove(name: string): Promise<void>;
	/** the host names under a prefix, so a sweep can find the expired ones */
	list(prefix: string): Promise<string[]>;
}

export interface LeaseOptions {
	account: LeaseAccount;
	ttlSeconds: number;
	plan: LeasePlan;
	deploy: LeaseDeploy;
	/** the clock, injectable for tests */
	now?: () => number;
}

export interface LoadCode {
	mainModule: string;
	modules: Record<string, unknown>;
	compatibilityDate?: string;
	limits?: Record<string, number>;
}

export interface LoadedEntrypoint {
	fetch(request: Request): Promise<Response>;
}

export interface LoadedWorker {
	getEntrypoint(name?: string): LoadedEntrypoint;
}

export interface LeaseLoader {
	load(code: LoadCode): LoadedWorker;
}

export interface Lease {
	loader: LeaseLoader;
	dispose(): Promise<void>;
}

const PREFIX = 'buildsmith-tmp-';
const HOST_NAME = /^buildsmith-tmp-([0-9a-z]+)-[0-9a-f]{8}$/;
const NULL_BODY_STATUS = [204, 205, 304];

function randomHex(bytes: number): string {
	const buffer = new Uint8Array(bytes);
	crypto.getRandomValues(buffer);
	return Array.from(buffer, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** the expiry a host name carries, in epoch milliseconds, or null for a name that is not ours */
function expiryOf(name: string): number | null {
	const match = HOST_NAME.exec(name);
	return match === null ? null : parseInt(match[1] as string, 36);
}

function toBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] as number);
	return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text);
	const bytes = new Uint8Array(new ArrayBuffer(binary.length));
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** `data` and `wasm` modules as base64, since the envelope is JSON */
function encodeModules(modules: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(modules).map(([name, value]) => {
			for (const key of ['data', 'wasm'] as const) {
				const raw = (value as Partial<Record<string, ArrayBuffer | Uint8Array>>)?.[key];
				if (raw === undefined) continue;
				const bytes =
					raw instanceof ArrayBuffer
						? new Uint8Array(raw)
						: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
				return [name, { [`${key}Base64`]: toBase64(bytes) }];
			}
			return [name, value];
		})
	);
}

/** refuses a load the host would refuse, before a request is spent on it */
function assertLoadCode(code: LoadCode): void {
	const raw = code as unknown as Record<string, unknown>;
	if (raw.globalOutbound !== undefined && raw.globalOutbound !== null) {
		throw new UsageError(
			'globalOutbound must stay null: an allow list is not built, so a loaded Worker gets no outbound route'
		);
	}
	if (raw.env !== undefined) {
		throw new UsageError('env is refused: host bindings never reach a loaded Worker');
	}
	if (typeof code.mainModule !== 'string' || code.mainModule === '') {
		throw new UsageError('load needs a mainModule');
	}
	if (typeof code.modules !== 'object' || code.modules === null) {
		throw new UsageError('load needs modules');
	}
}

/** deletes the hosts whose expiry has passed; a live host from another lease is left alone */
async function sweep(deploy: LeaseDeploy, now: number): Promise<void> {
	for (const name of await deploy.list(PREFIX)) {
		const expiresAt = expiryOf(name);
		if (expiresAt !== null && expiresAt <= now) await deploy.remove(name);
	}
}

export async function leaseLoader(options: LeaseOptions): Promise<Lease> {
	if (options.plan === 'free') {
		throw new UsageError(
			'the Worker Loader binding is Workers Paid only, so a Free account cannot hold a lease'
		);
	}
	if (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds <= 0) {
		throw new UsageError(
			`ttlSeconds must be a positive whole number of seconds, not ${options.ttlSeconds}`
		);
	}
	const now = options.now ?? (() => Date.now());

	await sweep(options.deploy, now());

	const expiresAt = now() + options.ttlSeconds * 1000;
	const name = `${PREFIX}${expiresAt.toString(36)}-${randomHex(4)}`;
	const token = randomHex(32);
	const { url } = await options.deploy.put(name, HOST_SCRIPT, [
		{ type: 'worker_loader', name: 'LOADER' },
		{ type: 'secret_text', name: 'LEASE_TOKEN', text: token },
		{ type: 'plain_text', name: 'LEASE_EXPIRES_AT', text: String(expiresAt) }
	]);
	const endpoint = `${url.replace(/\/+$/, '')}/run`;

	let disposed = false;

	const send = async (code: LoadCode, request: Request): Promise<Response> => {
		if (disposed) throw new UsageError('this lease was disposed; take a new one');
		if (now() >= expiresAt) throw new AuthError('the lease has run out; take a new one');

		const bytes = new Uint8Array(await request.arrayBuffer());
		const sent = await globalThis.fetch(endpoint, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-lease-token': token },
			body: JSON.stringify({
				load: { ...code, modules: encodeModules(code.modules) },
				request: {
					method: request.method,
					url: request.url,
					headers: [...request.headers],
					body: bytes.byteLength === 0 ? null : toBase64(bytes)
				}
			})
		});

		let reply: Record<string, unknown>;
		try {
			reply = (await sent.json()) as Record<string, unknown>;
		} catch {
			throw new TransportError(
				`the lease host answered HTTP ${sent.status} with no readable reply`
			);
		}
		if (!sent.ok) {
			if (typeof reply.refused !== 'string') {
				throw new TransportError(`the lease host failed with HTTP ${sent.status}`);
			}
			const message = `the lease host refused the load: ${reply.refused}`;
			throw sent.status === 401 || sent.status === 410
				? new AuthError(message)
				: new UsageError(message);
		}

		const { status, headers, body } = reply as {
			status: number;
			headers: [string, string][];
			body: string;
		};
		return new Response(NULL_BODY_STATUS.includes(status) ? null : fromBase64(body), {
			status,
			headers
		});
	};

	const loader: LeaseLoader = {
		load(code) {
			if (disposed) throw new UsageError('this lease was disposed; take a new one');
			assertLoadCode(code);
			return {
				getEntrypoint(entry = 'default') {
					if (entry !== 'default') {
						throw new UsageError(
							`only the default entrypoint is forwarded, not ${entry}`
						);
					}
					return { fetch: (request) => send(code, request) };
				}
			};
		}
	};

	return {
		loader,
		async dispose() {
			if (disposed) return;
			await options.deploy.remove(name);
			disposed = true;
		}
	};
}
