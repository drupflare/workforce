import { describe, expect, it } from 'vitest';
import { Budget } from '../../src/client/budget.js';
import { UsageError } from '../../src/client/errors.js';
import { HttpClient } from '../../src/client/fetch.js';
import {
	CONNECTIVITY_HEADROOM,
	Connectivity,
	egressFetch,
	serviceName,
	tunnelName,
	vpcNetworkBinding,
	vpcServiceBinding,
	type Tunnel,
	type VpcService
} from '../../src/connectivity.js';
import { envelope, stubFetch, type StubReply } from '../helpers/fetch.js';

function connectivity(replies: StubReply[]) {
	const { fetch, calls } = stubFetch(replies);
	const http = new HttpClient(() => ({ authorization: 'Bearer t' }), {
		fetch,
		budget: new Budget()
	});
	return { c: new Connectivity(http, 'acct'), calls };
}

const tunnels = (count: number, name = 'other') =>
	Array.from({ length: count }, (_, i) => ({
		id: `t${i}`,
		name: `${name}-${i}`,
		deleted_at: null
	}));

const managed = { kind: 'managed' } as const;
const acme = { kind: 'customer', id: 'acme' } as const;

describe('naming', () => {
	it('names the managed tunnel for the platform, and a customer tunnel for the customer', () => {
		expect(tunnelName(managed)).toBe('drupflare-managed');
		expect(tunnelName(acme)).toBe('drupflare-customer-acme');
	});

	it('keeps a customer whose id is "managed" from taking the platform tunnel name', () => {
		expect(tunnelName({ kind: 'customer', id: 'managed' })).not.toBe(tunnelName(managed));
	});

	it('refuses a customer id or service name the API would mangle', () => {
		expect(() => tunnelName({ kind: 'customer', id: 'Acme Corp' })).toThrow(UsageError);
		expect(() => serviceName(acme, 'Has Space')).toThrow(UsageError);
	});

	it('prefixes a service with its owner', () => {
		expect(serviceName(acme, 'db')).toBe('drupflare-customer-acme-db');
	});
});

describe('Connectivity.ensureTunnel', () => {
	it('returns the tunnel that already exists without creating another', async () => {
		const { c, calls } = connectivity([
			{ body: envelope([{ id: 'tid', name: 'drupflare-managed', deleted_at: null }]) }
		]);
		expect(await c.ensureTunnel(managed)).toMatchObject({
			id: 'tid',
			name: 'drupflare-managed'
		});
		expect(calls.map((call) => call.method)).toEqual(['GET']);
	});

	it('creates the tunnel when none exists, with the cloudflare config source', async () => {
		const { c, calls } = connectivity([
			{ body: envelope([]) },
			{ body: envelope({ id: 'new', created_at: '2026-12-26T00:00:00Z' }) }
		]);
		const made = await c.ensureTunnel(managed);
		expect(made.id).toBe('new');
		expect(calls[1]?.method).toBe('POST');
		expect(JSON.parse(String(calls[1]?.body))).toEqual({
			name: 'drupflare-managed',
			config_src: 'cloudflare'
		});
	});

	it('ignores deleted tunnels when it looks for the owner tunnel', async () => {
		const { c } = connectivity([
			{
				body: envelope([
					{ id: 'gone', name: 'drupflare-managed', deleted_at: '2026-01-01' }
				])
			},
			{ body: envelope({ id: 'fresh' }) }
		]);
		expect((await c.ensureTunnel(managed)).id).toBe('fresh');
	});

	it('refuses to pick one of two tunnels under the same name', async () => {
		const { c, calls } = connectivity([
			{
				body: envelope([
					{ id: 'a', name: 'drupflare-managed' },
					{ id: 'b', name: 'drupflare-managed' }
				])
			}
		]);
		await expect(c.ensureTunnel(managed)).rejects.toThrow(
			/2 tunnels are named drupflare-managed/
		);
		expect(calls).toHaveLength(1);
	});

	it('refuses to create once the account is at the headroom, before any POST', async () => {
		const { c, calls } = connectivity([{ body: envelope(tunnels(CONNECTIVITY_HEADROOM)) }]);
		await expect(c.ensureTunnel(acme)).rejects.toThrow(/cap is 1000/);
		expect(calls.map((call) => call.method)).toEqual(['GET']);
	});
});

describe('Connectivity tunnel token and delete', () => {
	it('reads the connector token by tunnel id', async () => {
		const { c, calls } = connectivity([{ body: envelope('connector-token') }]);
		expect(await c.tunnelToken('tid')).toBe('connector-token');
		expect(calls[0]?.url).toMatch(/\/accounts\/acct\/cfd_tunnel\/tid\/token$/);
	});

	it('deletes a tunnel by id', async () => {
		const { c, calls } = connectivity([{ body: envelope({}) }]);
		await c.deleteTunnel('tid');
		expect(calls[0]?.method).toBe('DELETE');
		expect(calls[0]?.url).toMatch(/\/cfd_tunnel\/tid$/);
	});
});

describe('Connectivity.ensureService', () => {
	const definition = {
		owner: acme,
		name: 'db',
		tunnelId: 'tid',
		hostname: 'db.internal',
		port: 5432,
		type: 'tcp' as const,
		tls: { mode: 'verify_full' as const, caCertificateId: 'ca-1' }
	};

	it('creates the service with TLS settings and the CA when none exists', async () => {
		const { c, calls } = connectivity([
			{ body: envelope([]) },
			{ body: envelope({ service_id: 'svc-1' }) }
		]);
		const made = await c.ensureService(definition);
		expect(made).toEqual({
			id: 'svc-1',
			name: 'drupflare-customer-acme-db',
			tunnelId: 'tid',
			owner: 'customer-acme'
		});
		const body = JSON.parse(String(calls[1]?.body));
		expect(body).toMatchObject({
			name: 'drupflare-customer-acme-db',
			type: 'tcp',
			tcp_port: 5432,
			host: { hostname: 'db.internal', resolver_network: { tunnel_id: 'tid' } },
			tls_settings: { cert_verification_mode: 'verify_full', ca_certificate_id: 'ca-1' }
		});
	});

	it('replaces the whole service on an update, so TLS settings are sent again', async () => {
		const { c, calls } = connectivity([
			{
				body: envelope([
					{
						service_id: 'svc-1',
						name: 'drupflare-customer-acme-db',
						host: { resolver_network: { tunnel_id: 'tid' } }
					}
				])
			},
			{ body: envelope({ service_id: 'svc-1' }) }
		]);
		await c.ensureService(definition);
		expect(calls[1]?.method).toBe('PUT');
		expect(calls[1]?.url).toMatch(/\/connectivity\/directory\/services\/svc-1$/);
		expect(JSON.parse(String(calls[1]?.body)).tls_settings).toEqual({
			cert_verification_mode: 'verify_full',
			ca_certificate_id: 'ca-1'
		});
	});

	it('sends the http port pair for an http service and no tls block when none is asked for', async () => {
		const { c, calls } = connectivity([
			{ body: envelope([]) },
			{ body: envelope({ service_id: 'svc-2' }) }
		]);
		await c.ensureService({ ...definition, type: 'http', tls: undefined });
		const body = JSON.parse(String(calls[1]?.body));
		expect(body).toMatchObject({ http_port: 5432, https_port: 5432 });
		expect(body).not.toHaveProperty('tls_settings');
	});

	it('refuses a new service at the headroom, before any POST', async () => {
		const { c, calls } = connectivity([{ body: envelope(tunnels(CONNECTIVITY_HEADROOM)) }]);
		await expect(c.ensureService(definition)).rejects.toThrow(/VPC services/);
		expect(calls.map((call) => call.method)).toEqual(['GET']);
	});
});

describe('Connectivity CA certificates', () => {
	it('uploads a CA with ca true and names it for its owner', async () => {
		const { c, calls } = connectivity([
			{ body: envelope([]) },
			{ body: envelope({ id: 'ca-9' }) }
		]);
		const ca = await c.ensureCaCertificate(acme, 'root', '-----BEGIN CERTIFICATE-----');
		expect(ca).toEqual({ id: 'ca-9', name: 'drupflare-customer-acme-root' });
		expect(JSON.parse(String(calls[1]?.body))).toEqual({
			name: 'drupflare-customer-acme-root',
			ca: true,
			certificates: '-----BEGIN CERTIFICATE-----'
		});
	});

	it('returns the CA already uploaded under that name without a second upload', async () => {
		const { c, calls } = connectivity([
			{ body: envelope([{ id: 'ca-1', name: 'drupflare-customer-acme-root', ca: true }]) }
		]);
		expect((await c.ensureCaCertificate(acme, 'root', 'pem')).id).toBe('ca-1');
		expect(calls).toHaveLength(1);
	});
});

describe('Connectivity virtual networks', () => {
	it('creates a virtual network for the owner when none exists', async () => {
		const { c, calls } = connectivity([
			{ body: envelope([]) },
			{ body: envelope({ id: 'vn-1' }) }
		]);
		expect(await c.ensureVirtualNetwork(managed)).toMatchObject({
			id: 'vn-1',
			name: 'drupflare-managed',
			isDefault: false
		});
		expect(calls[1]?.url).toMatch(/\/teamnet\/virtual_networks$/);
	});
});

describe('owner-keyed binding helpers', () => {
	const own: Tunnel = { id: 'tid', name: 'drupflare-customer-acme', createdAt: null };
	const foreign: Tunnel = { id: 'other', name: 'drupflare-managed', createdAt: null };

	it('binds the owner tunnel as a tunnel_id network', () => {
		expect(vpcNetworkBinding('NET', acme, own)).toEqual({
			type: 'vpc_network',
			name: 'NET',
			tunnel_id: 'tid'
		});
	});

	it('refuses to bind a tunnel that belongs to another owner', () => {
		expect(() => vpcNetworkBinding('NET', acme, foreign)).toThrow(/belongs to another owner/);
	});

	it('binds a service only when it was ensured for the same owner', () => {
		const service: VpcService = {
			id: 'svc-1',
			name: 'drupflare-customer-acme-db',
			tunnelId: 'tid',
			owner: 'customer-acme'
		};
		expect(vpcServiceBinding('DB', acme, service)).toEqual({
			type: 'vpc_service',
			name: 'DB',
			service_id: 'svc-1'
		});
		expect(() => vpcServiceBinding('DB', { kind: 'managed' }, service)).toThrow(
			/not ensured for this owner/
		);
	});

	it('refuses a service read back without an owner, since its owner cannot be shown', () => {
		const readBack: VpcService = { id: 'svc-2', name: 'x', tunnelId: null, owner: null };
		expect(() => vpcServiceBinding('DB', acme, readBack)).toThrow(UsageError);
	});
});

describe('egressFetch', () => {
	const calls: string[] = [];
	const bound = (label: string) => ({
		fetch: async (input: Request | string | URL) => {
			calls.push(`${label} ${input instanceof Request ? input.url : String(input)}`);
			return new Response(label);
		}
	});
	const fallback = async (input: Request | string | URL) => {
		calls.push(`fallback ${input instanceof Request ? input.url : String(input)}`);
		return new Response('fallback');
	};
	const route = (hosts: string[], label: string) => ({
		owner: acme,
		hosts,
		binding: bound(label)
	});

	it('sends a listed host through its binding and everything else through the fallback', async () => {
		calls.length = 0;
		const send = egressFetch(acme, [route(['api.internal:8443'], 'vpc')], fallback);
		expect(await (await send('https://api.internal:8443/x')).text()).toBe('vpc');
		expect(await (await send('https://example.com/')).text()).toBe('fallback');
		expect(calls).toEqual(['vpc https://api.internal:8443/x', 'fallback https://example.com/']);
	});

	it('matches a host with no port on any port, and a host:port only on that port', async () => {
		calls.length = 0;
		const send = egressFetch(
			acme,
			[route(['db.internal'], 'any'), route(['web:8080'], 'port')],
			fallback
		);
		await send('http://db.internal:5432/');
		await send('http://web:8080/');
		await send('http://web/');
		expect(calls).toEqual([
			'any http://db.internal:5432/',
			'port http://web:8080/',
			'fallback http://web/'
		]);
	});

	it('matches the host case-insensitively and reads a Request by its url', async () => {
		calls.length = 0;
		const send = egressFetch(acme, [route(['API.internal'], 'vpc')], fallback);
		await send(new Request('https://api.INTERNAL/path'));
		expect(calls).toEqual(['vpc https://api.internal/path']);
	});

	it('refuses a route declared for another owner, so a tenant never gets another tenant binding', () => {
		const other = { owner: { kind: 'managed' } as const, hosts: ['x'], binding: bound('m') };
		expect(() => egressFetch(acme, [other], fallback)).toThrow(
			/a route for managed cannot be used by customer-acme/
		);
	});

	it('refuses a host routed twice rather than letting order decide', () => {
		expect(() =>
			egressFetch(
				acme,
				[route(['a.internal'], 'one'), route(['A.internal'], 'two')],
				fallback
			)
		).toThrow(/is routed twice/);
	});
});
