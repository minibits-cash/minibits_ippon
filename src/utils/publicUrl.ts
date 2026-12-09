import { lookup } from 'node:dns/promises'
import { BlockList, isIPv4 } from 'node:net'
import AppError, { Err } from './AppError'

// Everything that is not the public internet: loopback, RFC 1918, CGNAT, link-local
// (cloud metadata at 169.254.169.254), benchmarking, multicast, reserved, ULA, NAT64.
const blocked = new BlockList()
for (const [net, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) blocked.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
    ['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net, prefix, 'ipv6')

// BlockList matches IPv4-mapped IPv6 (::ffff:7f00:1) against the IPv4 rules on its own.
export const isBlockedAddress = (address: string) => blocked.check(address, isIPv4(address) ? 'ipv4' : 'ipv6')

/**
 * For URLs taken from untrusted input that the server will fetch: https only, no credentials,
 * default port, and every resolved address must be public. Returns the parsed URL.
 *
 * ponytail: checks DNS once, so a rebinding host could flip to a private IP before fetch resolves
 * it again. Pin the resolved address in a custom undici dispatcher if that window matters.
 */
export async function assertPublicUrl(raw: string, caller: string): Promise<URL> {
    const reject = (reason: string): never => {
        throw new AppError(400, Err.VALIDATION_ERROR, `Invalid URL: ${reason}`, { caller })
    }

    let url: URL
    try {
        url = new URL(raw)
    } catch {
        return reject('malformed')
    }
    if (url.protocol !== 'https:') reject('https required')
    if (url.username || url.password) reject('credentials not allowed')
    if (url.port) reject('custom port not allowed')

    const host = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = await lookup(host, { all: true }).catch(() => reject('host does not resolve'))
    if (addresses.some(a => isBlockedAddress(a.address))) reject('host resolves to a non-public address')

    return url
}

/** fetch() for untrusted URLs: public hosts only, no redirects, 5s budget, JSON body. */
export async function fetchPublicJson(raw: string, caller: string): Promise<any> {
    const url = await assertPublicUrl(raw, caller)
    // ponytail: no body size cap, LNURL responses are tiny; stream with a byte limit if abused.
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
    return res.json()
}
