/**
 * dsh-login — client admission: which peers may reach the gate, expressed as
 * IPv4 CIDR membership. IPv6 only recognizes `::1` and IPv4-mapped addresses.
 *
 * @module @deepseek-ai/dsh-login/cidr
 */

/** One parsed IPv4 network. */
export interface Cidr {
  /** Canonical `network/bits` text. */
  readonly spec: string
  /** Network address as an unsigned 32-bit integer. */
  readonly network: number
  /** Network mask as an unsigned 32-bit integer. */
  readonly mask: number
  /** Prefix length. */
  readonly bits: number
}

/** A classified peer address. */
export interface Peer {
  readonly kind: 'loopback4' | 'loopback6' | 'v4' | 'other'
  readonly text: string
}

/**
 * Classify a socket's remote address.
 * @param address - `socket.remoteAddress`, or anything else.
 * @returns the peer classification, or `undefined` when the socket has no address.
 */
export function normalizePeerIp(address: string | undefined): Peer | undefined {
  if (typeof address !== 'string' || address.length === 0) return undefined
  const ip = address.startsWith('::ffff:') ? address.slice(7) : address
  if (ip === '::1') return { kind: 'loopback6', text: ip }
  if (isIpv4(ip)) return { kind: ip.split('.')[0] === '127' ? 'loopback4' : 'v4', text: ip }
  return { kind: 'other', text: ip }
}

/**
 * Whether a peer is this machine.
 * @param peer - a classified peer, or `undefined`.
 * @returns true for IPv4 and IPv6 loopback.
 */
export function isLoopbackPeer(peer: Peer | undefined): boolean {
  return peer !== undefined && (peer.kind === 'loopback4' || peer.kind === 'loopback6')
}

/**
 * Whether text is a dotted-quad IPv4 address.
 * @param ip - candidate text.
 * @returns true for four decimal octets of at most 255.
 */
export function isIpv4(ip: string): boolean {
  const parts = ip.split('.')
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * Parse one CIDR specification.
 * @param spec - `a.b.c.d` or `a.b.c.d/n`.
 * @returns the parsed network.
 * @throws when the address is not IPv4 or the prefix length is not 0-32.
 */
export function parseCidr(spec: string): Cidr {
  const raw = spec.trim()
  if (raw.length === 0) throw new Error('empty CIDR')
  const [ip = '', bitsRaw] = raw.split('/')
  if (!isIpv4(ip)) throw new Error(`CIDR must be IPv4: ${raw}`)
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw)
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) throw new Error(`bad prefix length: ${raw}`)
  const network = ipv4ToInt(ip)
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return { spec: `${ip}/${String(bits)}`, network: (network & mask) >>> 0, mask, bits }
}

/**
 * Parse a configured CIDR list.
 * @param list - candidate specifications.
 * @returns the parsed networks, in order.
 * @throws from {@link parseCidr} on the first invalid entry.
 */
export function parseCidrList(list: readonly string[]): Cidr[] {
  return list.map(item => parseCidr(item))
}

/**
 * Whether an IPv4 address belongs to any of the networks.
 * @param ip - candidate address.
 * @param cidrs - allowed networks.
 * @returns true when at least one network contains the address.
 */
export function ipv4InCidrs(ip: string, cidrs: readonly Cidr[]): boolean {
  if (!isIpv4(ip)) return false
  const n = ipv4ToInt(ip)
  return cidrs.some(cidr => ((n & cidr.mask) >>> 0) === cidr.network)
}

/** @param ip - dotted quad. @returns the address as an unsigned 32-bit integer. */
function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0)
}
