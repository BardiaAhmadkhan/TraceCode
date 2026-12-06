const defaultMembership = [{ name: 'default', aliases: [] }];
export const attachmentsOf = (service) => service.networks ?? defaultMembership;

// Each bit is a service, not a path between services. A collector joins one
// network. Cover all exporters with the fewest collectors without introducing an
// edge between two application networks. Bound: 12 networks × 2^12 states.
export function networkLayout(services) {
  if (!services.length || services.length > 12)
    throw Error('A private network layout requires 1–12 services.');
  const networks = new Map();
  for (const [i, service] of services.entries()) {
    for (const net of attachmentsOf(service)) {
      if (!networks.has(net.name)) networks.set(net.name, { name: net.name, mask: 0, members: [] });
      const item = networks.get(net.name);
      if (!(item.mask & (1 << i))) {
        item.mask |= 1 << i;
        item.members.push(service.name);
      }
    }
  }
  if (!networks.size || networks.size > 12) throw Error('A project can use up to 12 private networks.');
  const rows = [...networks.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const full = (1 << services.length) - 1,
    dp = new Array(full + 1);
  dp[0] = { names: [], exposure: 0 };
  for (const row of rows) {
    // Descending order prevents reusing this placement in the same iteration.
    for (let mask = full - 1; mask >= 0; mask--) {
      const prior = dp[mask],
        next = mask | row.mask;
      if (!prior || next === mask) continue;
      const exposure = prior.exposure + row.members.length,
        current = dp[next];
      const names = [...prior.names, row.name];
      if (
        !current ||
        names.length < current.names.length ||
        (names.length === current.names.length &&
          (exposure < current.exposure ||
            (exposure === current.exposure && names.join('\0') < current.names.join('\0'))))
      )
        dp[next] = { names, exposure };
    }
  }
  const collectors = dp[full].names;
  const routes = Object.fromEntries(
    services.map((service) => {
      const own = new Set(attachmentsOf(service).map((n) => n.name));
      const peers = new Set();
      for (const candidate of services)
        for (const net of attachmentsOf(candidate))
          if (own.has(net.name)) {
            peers.add(candidate.name);
            if (candidate.alias) peers.add(candidate.alias);
            for (const alias of net.aliases) peers.add(alias);
          }
      return [
        service.name,
        { collector: collectors.find((n) => own.has(n)), peers: [...peers].sort() },
      ];
    }),
  );
  return {
    networks: rows.map(({ name, members }) => ({ name, members: members.sort() })),
    collectors,
    routes,
  };
}
