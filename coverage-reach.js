function makeCoverageReach(sources, maxHops, radius, frequency) {
  const [origin, ...relays] = sources;
  const network = tripRadioConstraint(origin.metadata ?? {});
  const root = { source: origin, hops: 0, network, previous: null };
  const queue = [root];
  return {
    relays: relays.filter(source => source.metadata?.role !== 1),
    maxHops, radius, frequency, queue, reached: new Map([[origin, root]]), links: new Map(),
    visited: new Set(), cursor: 0, checks: 0, missing: 0, paused: false,
  };
}

function coverageChain(state) {
  const path = [];
  for (let step = state; step; step = step.previous) path.push(step.source);
  return path.reverse();
}

async function extendCoverageReach(graph, assess, signal, progress, batchLimit = 72) {
  const limit = graph.checks + batchLimit;
  graph.paused = false;
  while (graph.cursor < graph.queue.length) {
    signal.throwIfAborted();
    const state = graph.queue[graph.cursor];
    if (state.hops >= graph.maxHops) {
      graph.cursor++;
      continue;
    }
    state.pending ??= graph.relays.filter(source => source !== state.source)
      .map(source => ({ source, meters: radioModel.distance(state.source.point, source.point) }))
      .filter(({ meters }) => meters >= 10 && meters <= graph.radius)
      .sort((a, b) => b.meters - a.meters);
    while (state.pending.length) {
      signal.throwIfAborted();
      const { source, meters } = state.pending.at(-1);
      const network = extendTripRadio(state.network, tripRadioConstraint(source.metadata ?? {}));
      const label = network && tripNetworkLabel(source.index, network);
      if (!network || graph.frequency < network.low || graph.frequency > network.high || graph.visited.has(label)) {
        state.pending.pop();
        continue;
      }

      const key = [state.source.index, source.index].sort((a, b) => a - b).join(':');
      let result = graph.links.get(key);
      if (!result) {
        if (graph.checks >= limit) {
          graph.paused = true;
          return;
        }
        result = await assess(state.source, source, meters, signal);
        signal.throwIfAborted();
        graph.links.set(key, result);
        graph.checks++;
        if (result.missing || result.buildingsIncomplete) graph.missing++;
      }
      state.pending.pop();
      if (result.allowed && freeClearanceTrip(result)) {
        const next = { source, network, hops: state.hops + 1, previous: state };
        graph.visited.add(label);
        graph.queue.push(next);
        if (!graph.reached.has(source)) graph.reached.set(source, next);
      }
      progress();
    }
    graph.cursor++;
  }
}

async function assessCoverageLink(profiles, from, to, meters, signal) {
  const settings = { ...from.settings, heightB: to.settings.heightA, roofB: to.settings.roofA };
  const positions = [from.metadata, to.metadata];
  const useCache = !settings.roofA && !settings.roofB;
  const previous = useCache ? profiles.lookup(from.point, to.point, positions, settings) : null;
  if (previous) return previous;
  try {
    const samples = await sampleRadioPath(from.point, to.point, meters, settings, signal);
    signal.throwIfAborted();
    if ((settings.roofA && samples.building.roofs[0] == null) || (settings.roofB && samples.building.roofs[1] == null)) {
      return { missing: true };
    }
    const analysis = analyzeRadioPath(samples, meters, settings, positions);
    return profiles.record(from.point, to.point, positions, settings, analysis, samples.building.state);
  } catch {
    signal.throwIfAborted();
    return { missing: true };
  }
}
