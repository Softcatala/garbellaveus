// Preload (node --require) that pins hostnames to addresses, like curl --resolve.
// FAT_RESOLVE="host=ip[,host=ip]". TLS still uses the hostname for SNI and the
// certificate check; only the address the socket connects to changes.
//
// Needed in GitLab CI: the runner's DNS answers Softcatalà's public names with
// the public IP (193.144.12.7), which refuses connections from inside the
// network. Hosts on the private network (dockerkvm1, 10.50.0.1) serve the same
// sites.
const dns = require('node:dns');
const pins = new Map(
  (process.env.FAT_RESOLVE || '')
    .split(',')
    .map((pair) => pair.trim().split('='))
    .filter(([host, ip]) => host && ip),
);

if (pins.size > 0) {
  const lookup = dns.lookup;
  dns.lookup = function (hostname, options, callback) {
    const ip = pins.get(hostname);
    if (!ip) return lookup.call(dns, hostname, options, callback);
    if (typeof options === 'function') { callback = options; options = {}; }
    const family = ip.includes(':') ? 6 : 4;
    if (options && options.all) return process.nextTick(callback, null, [{ address: ip, family }]);
    return process.nextTick(callback, null, ip, family);
  };
}
