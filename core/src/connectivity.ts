/**
 * Cloudflare Tunnels, VPC services and the private networks a Worker reaches through them.
 *
 * Everything is keyed by owner. A tunnel or service is named for the owner that asked for it, and a
 * binding helper refuses a tunnel that belongs to someone else, so a Worker cannot be bound to another
 * tenant's network by accident. The managed platform has one owner of its own, so it holds one tunnel
 * no matter how many sites it serves.
 *
 * Caps are per account: 1,000 tunnels, 1,000 VPC services and 1,000 virtual networks. Every ensure
 * counts first and refuses before creating once the count is near the cap, which names the cap rather
 * than relaying a quota error from a later call.
 */

import { UsageError } from './client/errors.js';
import type { HttpClient } from './client/fetch.js';
import { collect } from './client/paginate.js';
import type { Binding } from './worker/bindings.js';

/** Published per-account caps for the connectivity family. */
export const CONNECTIVITY_LIMITS = {
	tunnels: 1000,
	vpcServices: 1000,
	virtualNetworks: 1000
} as const;

/** Refuse a create once this many exist, so the 1,000 cap is never reached by surprise. */
export const CONNECTIVITY_HEADROOM = 950;

/** Who a tunnel or service is for. Customer ids cannot collide with the managed owner. */
export type ConnectivityOwner = { kind: 'managed' } | { kind: 'customer'; id: string };

const SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** The owner's segment of a name: `managed`, or `customer-<id>`. */
export function ownerKey(owner: ConnectivityOwner): string {
	if (owner.kind === 'managed') return 'managed';
	if (!SLUG.test(owner.id)) {
		throw new UsageError(
			`${owner.id} is not a usable customer id: lower case, digits and hyphens`
		);
	}
	return `customer-${owner.id}`;
}

/** The one tunnel an owner holds, e.g. `drupflare-managed`. */
export function tunnelName(owner: ConnectivityOwner): string {
	return `drupflare-${ownerKey(owner)}`;
}

/** A VPC service named for its owner, e.g. `drupflare-customer-acme-db`. */
export function serviceName(owner: ConnectivityOwner, service: string): string {
	if (!SLUG.test(service)) {
		throw new UsageError(
			`${service} is not a usable service name: lower case, digits and hyphens`
		);
	}
	return `drupflare-${ownerKey(owner)}-${service}`;
}

export interface Tunnel {
	id: string;
	name: string;
	createdAt: string | null;
}

export interface VirtualNetwork {
	id: string;
	name: string;
	isDefault: boolean;
}

export interface CaCertificate {
	id: string;
	name: string;
}

export type CertVerificationMode = 'verify_full' | 'verify_ca' | 'disabled';

export interface VpcServiceDefinition {
	owner: ConnectivityOwner;
	/** the service name without its owner prefix */
	name: string;
	tunnelId: string;
	/** the host the tunnel's resolver answers for, and the certificate must name */
	hostname: string;
	port: number;
	/** `tcp` for a raw socket; `http` serves on separate HTTP and HTTPS ports */
	type: 'tcp' | 'http';
	tls?: { mode: CertVerificationMode; caCertificateId?: string };
}

export interface VpcService {
	id: string;
	name: string;
	tunnelId: string | null;
	/** the owner key this service was ensured for; null for a service read back without one */
	owner: string | null;
}

interface TunnelRow {
	id?: string;
	name?: string;
	created_at?: string;
	deleted_at?: string | null;
}

/** Cloudflare Tunnels, VPC services, virtual networks and CA certificates for one account. */
export class Connectivity {
	constructor(
		private readonly http: HttpClient,
		private readonly accountId: string
	) {}

	private get root(): string {
		return `/accounts/${this.accountId}`;
	}

	async listTunnels(): Promise<Tunnel[]> {
		const rows = await collect<TunnelRow>(this.http, `${this.root}/cfd_tunnel`);
		return rows
			.filter((row) => row.deleted_at == null)
			.map((row) => ({
				id: String(row.id ?? ''),
				name: String(row.name ?? ''),
				createdAt: row.created_at ?? null
			}));
	}

	async createTunnel(name: string): Promise<Tunnel> {
		const row = await this.http.request<TunnelRow>(`${this.root}/cfd_tunnel`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name, config_src: 'cloudflare' })
		});
		return { id: String(row.id ?? ''), name, createdAt: row.created_at ?? null };
	}

	/** The connector token a cloudflared process runs with. A secret: never log or print it. */
	async tunnelToken(tunnelId: string): Promise<string> {
		return this.http.request<string>(`${this.root}/cfd_tunnel/${tunnelId}/token`);
	}

	async deleteTunnel(tunnelId: string): Promise<void> {
		await this.http.send(`${this.root}/cfd_tunnel/${tunnelId}`, { method: 'DELETE' });
	}

	/**
	 * The tunnel this owner holds, created if absent.
	 *
	 * Two tunnels under one name is refused rather than resolved by picking one, because a binding made
	 * to the wrong one would be silent.
	 */
	async ensureTunnel(owner: ConnectivityOwner): Promise<Tunnel> {
		const name = tunnelName(owner);
		const tunnels = await this.listTunnels();
		const matches = tunnels.filter((t) => t.name === name);
		const [only, ...extra] = matches;
		if (only !== undefined && extra.length > 0) {
			throw new UsageError(
				`${matches.length} tunnels are named ${name}; delete the extras by id before ensuring this owner`
			);
		}
		if (only !== undefined) return only;
		refuseNear('tunnels', tunnels.length, CONNECTIVITY_LIMITS.tunnels);
		return this.createTunnel(name);
	}

	async listVirtualNetworks(): Promise<VirtualNetwork[]> {
		const rows = await collect<{ id?: string; name?: string; is_default_network?: boolean }>(
			this.http,
			`${this.root}/teamnet/virtual_networks`
		);
		return rows.map((row) => ({
			id: String(row.id ?? ''),
			name: String(row.name ?? ''),
			isDefault: row.is_default_network === true
		}));
	}

	async createVirtualNetwork(name: string): Promise<VirtualNetwork> {
		const row = await this.http.request<{ id?: string; name?: string }>(
			`${this.root}/teamnet/virtual_networks`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name, is_default_network: false })
			}
		);
		return { id: String(row.id ?? ''), name, isDefault: false };
	}

	async ensureVirtualNetwork(owner: ConnectivityOwner): Promise<VirtualNetwork> {
		const name = tunnelName(owner);
		const networks = await this.listVirtualNetworks();
		const found = networks.find((n) => n.name === name);
		if (found !== undefined) return found;
		refuseNear('virtual networks', networks.length, CONNECTIVITY_LIMITS.virtualNetworks);
		return this.createVirtualNetwork(name);
	}

	async listServices(): Promise<VpcService[]> {
		const rows = await collect<{
			service_id?: string;
			id?: string;
			name?: string;
			host?: { resolver_network?: { tunnel_id?: string }; network?: { tunnel_id?: string } };
		}>(this.http, `${this.root}/connectivity/directory/services`);
		return rows.map((row) => ({
			id: String(row.service_id ?? row.id ?? ''),
			name: String(row.name ?? ''),
			tunnelId: row.host?.resolver_network?.tunnel_id ?? row.host?.network?.tunnel_id ?? null,
			owner: null
		}));
	}

	async deleteService(serviceId: string): Promise<void> {
		await this.http.send(`${this.root}/connectivity/directory/services/${serviceId}`, {
			method: 'DELETE'
		});
	}

	/**
	 * Creates the service, or replaces it when one with this owner's name exists.
	 *
	 * An update replaces the whole configuration, TLS settings included, so the body is always the full
	 * definition rather than the fields that changed.
	 */
	async ensureService(definition: VpcServiceDefinition): Promise<VpcService> {
		const name = serviceName(definition.owner, definition.name);
		const body = JSON.stringify(serviceBody(name, definition));
		const owner = ownerKey(definition.owner);
		const services = await this.listServices();
		const existing = services.find((s) => s.name === name);
		if (existing !== undefined) {
			const row = await this.http.request<{ service_id?: string; id?: string }>(
				`${this.root}/connectivity/directory/services/${existing.id}`,
				{ method: 'PUT', headers: { 'content-type': 'application/json' }, body }
			);
			return {
				id: String(row.service_id ?? row.id ?? existing.id),
				name,
				tunnelId: definition.tunnelId,
				owner
			};
		}
		refuseNear('VPC services', services.length, CONNECTIVITY_LIMITS.vpcServices);
		const row = await this.http.request<{ service_id?: string; id?: string }>(
			`${this.root}/connectivity/directory/services`,
			{ method: 'POST', headers: { 'content-type': 'application/json' }, body }
		);
		return {
			id: String(row.service_id ?? row.id ?? ''),
			name,
			tunnelId: definition.tunnelId,
			owner
		};
	}

	async listCaCertificates(): Promise<CaCertificate[]> {
		const rows = await collect<{ id?: string; name?: string; ca?: boolean }>(
			this.http,
			`${this.root}/mtls_certificates`
		);
		return rows
			.filter((row) => row.ca === true)
			.map((row) => ({ id: String(row.id ?? ''), name: String(row.name ?? '') }));
	}

	/** A private CA the VPC service trusts, uploaded as PEM. */
	async uploadCaCertificate(name: string, pem: string): Promise<CaCertificate> {
		const row = await this.http.request<{ id?: string; name?: string }>(
			`${this.root}/mtls_certificates`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name, ca: true, certificates: pem })
			}
		);
		return { id: String(row.id ?? ''), name };
	}

	/** The CA this owner uploaded under `name`, uploaded if absent. */
	async ensureCaCertificate(
		owner: ConnectivityOwner,
		name: string,
		pem: string
	): Promise<CaCertificate> {
		const key = serviceName(owner, name);
		const found = (await this.listCaCertificates()).find((c) => c.name === key);
		if (found !== undefined) return found;
		return this.uploadCaCertificate(key, pem);
	}

	async deleteCaCertificate(id: string): Promise<void> {
		await this.http.send(`${this.root}/mtls_certificates/${id}`, { method: 'DELETE' });
	}
}

function refuseNear(what: string, count: number, cap: number): void {
	if (count >= CONNECTIVITY_HEADROOM) {
		throw new UsageError(
			`this account holds ${count} ${what} and the cap is ${cap}; delete unused ones before creating another`
		);
	}
}

function serviceBody(name: string, definition: VpcServiceDefinition): Record<string, unknown> {
	const host = {
		hostname: definition.hostname,
		resolver_network: { tunnel_id: definition.tunnelId }
	};
	const ports =
		definition.type === 'tcp'
			? { tcp_port: definition.port }
			: { http_port: definition.port, https_port: definition.port };
	return {
		name,
		type: definition.type,
		host,
		...ports,
		...(definition.tls === undefined
			? {}
			: {
					tls_settings: {
						cert_verification_mode: definition.tls.mode,
						...(definition.tls.caCertificateId === undefined
							? {}
							: { ca_certificate_id: definition.tls.caCertificateId })
					}
				})
	};
}

/**
 * A binding to a tunnel, refused when the tunnel is not this owner's.
 *
 * Takes the owner beside the tunnel so the check cannot be skipped by passing a tunnel from another
 * tenant's record.
 */
export function vpcNetworkBinding(
	bindingName: string,
	owner: ConnectivityOwner,
	tunnel: Tunnel
): Binding {
	if (tunnel.name !== tunnelName(owner)) {
		throw new UsageError(
			`tunnel ${tunnel.name} belongs to another owner and cannot be bound for ${tunnelName(owner)}`
		);
	}
	return { type: 'vpc_network', name: bindingName, tunnel_id: tunnel.id };
}

/** A binding to a VPC service, refused when the service is not this owner's. */
export function vpcServiceBinding(
	bindingName: string,
	owner: ConnectivityOwner,
	service: VpcService
): Binding {
	if (service.owner !== ownerKey(owner)) {
		throw new UsageError(
			`service ${service.name} was not ensured for this owner and cannot be bound`
		);
	}
	return { type: 'vpc_service', name: bindingName, service_id: service.id };
}

/** The part of a Worker binding the router calls. A VPC binding answers `fetch` as well. */
export interface FetchBinding {
	fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

export type EgressFetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

export interface EgressRoute {
	/** the owner this route's binding was declared for */
	owner: ConnectivityOwner;
	/** `host` or `host:port`, matched against the request URL; a host with no port matches any port */
	hosts: readonly string[];
	binding: FetchBinding;
}

/**
 * A fetch that sends the listed hosts through their VPC binding and everything else through `fallback`.
 *
 * Refuses a route declared for another owner, so a Worker built for one tenant cannot be handed
 * another tenant's binding, and refuses a host routed twice rather than letting list order decide.
 */
export function egressFetch(
	owner: ConnectivityOwner,
	routes: readonly EgressRoute[],
	fallback: EgressFetch
): EgressFetch {
	const table = new Map<string, FetchBinding>();
	for (const route of routes) {
		if (ownerKey(route.owner) !== ownerKey(owner)) {
			throw new UsageError(
				`a route for ${ownerKey(route.owner)} cannot be used by ${ownerKey(owner)}`
			);
		}
		for (const host of route.hosts) {
			const key = host.toLowerCase();
			if (table.has(key)) throw new UsageError(`${host} is routed twice`);
			table.set(key, route.binding);
		}
	}
	return (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const port = url.port || (url.protocol === 'https:' ? '443' : '80');
		const bound = table.get(`${url.hostname}:${port}`) ?? table.get(url.hostname);
		return bound === undefined ? fallback(input, init) : bound.fetch(input, init);
	};
}
