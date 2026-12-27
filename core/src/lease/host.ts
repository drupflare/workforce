/**
 * The script a lease deploys: one Worker that holds the Worker Loader binding and runs what it is sent.
 *
 * This is the enforcement point. The caller applies the same rules before it sends anything, but the
 * host does not trust the caller, so every refusal is repeated here. The script is plain JavaScript in
 * a string so the seam can upload it unchanged, wherever the host is placed.
 */
export const HOST_SCRIPT = `function refuse(status, reason) {
	return Response.json({ refused: reason }, { status });
}

function sameText(a, b) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

function fromBase64(text) {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function toBase64(bytes) {
	let binary = '';
	for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
	return btoa(binary);
}

function decodeModules(modules) {
	const out = {};
	for (const [name, value] of Object.entries(modules)) {
		if (typeof value?.dataBase64 === 'string') {
			out[name] = { data: fromBase64(value.dataBase64).buffer };
		} else if (typeof value?.wasmBase64 === 'string') {
			out[name] = { wasm: fromBase64(value.wasmBase64).buffer };
		} else out[name] = value;
	}
	return out;
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (request.method !== 'POST' || url.pathname !== '/run') {
			return refuse(404, 'the host answers POST /run only');
		}
		if (Date.now() >= Number(env.LEASE_EXPIRES_AT)) {
			return refuse(410, 'the lease has expired');
		}
		if (!sameText(request.headers.get('x-lease-token') ?? '', env.LEASE_TOKEN)) {
			return refuse(401, 'the lease token is missing or wrong');
		}

		let envelope;
		try {
			envelope = await request.json();
		} catch (error) {
			return refuse(400, 'the body is not JSON');
		}
		const load = envelope?.load;
		if (typeof load !== 'object' || load === null) {
			return refuse(400, 'load is missing');
		}
		if (load.globalOutbound !== undefined && load.globalOutbound !== null) {
			return refuse(403, 'globalOutbound must stay null; an allow list is not built');
		}
		if (load.env !== undefined) {
			return refuse(403, 'env is refused; host bindings never reach a loaded Worker');
		}
		if (typeof load.mainModule !== 'string' || load.mainModule === '') {
			return refuse(400, 'load needs a mainModule');
		}
		if (typeof load.modules !== 'object' || load.modules === null) {
			return refuse(400, 'load needs modules');
		}
		const sent = envelope.request;
		if (typeof sent !== 'object' || sent === null) {
			return refuse(400, 'request is missing');
		}

		const options = {
			mainModule: load.mainModule,
			modules: decodeModules(load.modules),
			env: {},
			globalOutbound: null
		};
		if (load.compatibilityDate !== undefined) options.compatibilityDate = load.compatibilityDate;
		if (load.limits !== undefined) options.limits = load.limits;

		let inner;
		try {
			inner = new Request(sent.url, {
				method: sent.method,
				headers: sent.headers,
				body: sent.body === null || sent.body === undefined ? undefined : fromBase64(sent.body)
			});
		} catch (error) {
			return refuse(400, 'the request could not be rebuilt');
		}

		try {
			const worker = env.LOADER.load(options);
			const response = await worker.getEntrypoint().fetch(inner);
			const bytes = new Uint8Array(await response.arrayBuffer());
			return Response.json({
				status: response.status,
				headers: [...response.headers],
				body: toBase64(bytes)
			});
		} catch (error) {
			const reason = error && error.message ? error.message : String(error);
			return Response.json({ failed: reason }, { status: 502 });
		}
	}
};
`;
