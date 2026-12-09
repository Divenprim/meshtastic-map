function tripCandidates(positions, age, endpoints, now = Date.now()) {
  const cutoff = now - 86400000 * Number(age);
  return positions.filter(node => {
    const time = Date.parse(node.positionTime);
    return node.role !== 1 && !endpoints.some(endpoint => endpoint?.id === node.id)
      && (age === 'all' || (time >= cutoff && time <= now));
  }).map(node => ({ ...node, lng: node.longitude, lat: node.latitude }));
}

function makeTripGraph(start, end, positions, [startData, endData], maxLinks, maxMeters) {
  const a = { ...startData, ...start, id: 'A', name: 'Точка A', index: 0 };
  const b = { ...endData, ...end, id: 'B', name: 'Точка B', index: 1, remaining: 0 };
  a.remaining = radioModel.distance(a, b);
  const vertices = [b];
  if (maxLinks > 1) {
    for (const node of positions) {
      const remaining = radioModel.distance(node, b);
      if (Math.ceil(radioModel.distance(a, node) / maxMeters) + Math.ceil(remaining / maxMeters) > maxLinks) continue;
      vertices.push({ ...node, index: vertices.length + 1, remaining });
    }
  }
  return { a, b, vertices, maxLinks, maxMeters, tested: new Map(), checked: 0, reused: 0, rejected: [] };
}

function tripLinkKey(graph, from, to) {
  return Math.min(from.index, to.index) * (graph.vertices.length + 1) + Math.max(from.index, to.index);
}

function makeTripLink(graph, from, to, meters) {
  // Keep the antenna settings for A and B on their respective ends.
  const reverse = to === graph.a || from === graph.b || (from !== graph.a && to !== graph.b && from.index > to.index);
  const [a, b] = reverse ? [to, from] : [from, to];
  return { key: tripLinkKey(graph, from, to), a, b, meters };
}

const noTripRadioConstraint = { low: -Infinity, high: Infinity, preset: undefined };

function tripRadioConstraint(node) {
  if (!node.defaultChannel) return noTripRadioConstraint;
  const region = radioRegions.get(node.radioRegion);
  return { low: region?.[1] ?? -Infinity, high: region?.[2] ?? Infinity, preset: radioPresets[node.modemPreset] };
}

function extendTripRadio(network, constraint) {
  if (constraint === noTripRadioConstraint) return network;
  if (constraint.preset && network.preset && network.preset !== constraint.preset) return null;
  const low = Math.max(network.low, constraint.low);
  const high = Math.min(network.high, constraint.high);
  if (low >= high) return null;
  return { low, high, preset: network.preset ?? constraint.preset };
}

class TripQueue {
  items = [];

  push(entry) {
    let index = this.items.length;
    this.items.push(entry);
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.items[parent].priority <= entry.priority) break;
      this.items[index] = this.items[parent];
      index = parent;
    }
    this.items[index] = entry;
  }

  pop() {
    const first = this.items[0];
    const last = this.items.pop();
    if (!this.items.length) return first;
    let index = 0;
    while (2 * index + 1 < this.items.length) {
      const left = 2 * index + 1;
      const right = left + 1;
      const child = right < this.items.length && this.items[right].priority < this.items[left].priority ? right : left;
      if (last.priority <= this.items[child].priority) break;
      this.items[index] = this.items[child];
      index = child;
    }
    this.items[index] = last;
    return first;
  }
}

function tripRemainingCost(meters, hops, maxMeters) {
  let cost = Infinity;
  for (let count = Math.max(1, Math.ceil(meters / maxMeters)); count <= hops; count++) {
    cost = Math.min(cost, count + (meters / 12500) ** 2 / count);
  }
  return cost;
}

function pathFromTripState(state) {
  const path = [];
  for (let item = state; item.edge; item = item.previous) path.push(item.edge);
  return path.reverse();
}

function tripNetworkLabel(index, { low, high, preset }) {
  return `${index}|${low}|${high}|${preset ?? ''}`;
}

function checkedTrip(graph, signal) {
  const { a, b, maxLinks, tested } = graph;
  const visited = new Set();
  const neighbors = new Map();
  for (const link of tested.values()) {
    if (!link.result.allowed) continue;
    for (const [from, to] of [[link.a, link.b], [link.b, link.a]]) {
      if (from === b || to === a) continue;
      if (!neighbors.has(from.index)) neighbors.set(from.index, []);
      neighbors.get(from.index).push({ from, to, link });
    }
  }
  const root = { node: a, network: tripRadioConstraint(a), hops: 0 };
  const endRadio = tripRadioConstraint(b);
  const queue = [root];
  let closest = root;
  for (let index = 0; index < queue.length; index++) {
    signal.throwIfAborted();
    const state = queue[index];
    if (state.node === b) return { path: pathFromTripState(state), complete: true };
    if (state.node.remaining < closest.node.remaining) closest = state;
    if (state.hops >= maxLinks) continue;
    for (const edge of neighbors.get(state.node.index) ?? []) {
      const { to } = edge;
      const network = extendTripRadio(state.network, tripRadioConstraint(to));
      if (!network || !extendTripRadio(network, endRadio)) continue;
      const label = tripNetworkLabel(to.index, network);
      if (visited.has(label)) continue;
      visited.add(label);
      queue.push({ node: to, network, hops: state.hops + 1, previous: state, edge });
    }
  }
  return { path: pathFromTripState(closest), complete: false };
}

async function bestTrip(graph, signal) {
  const { a, b, vertices, maxLinks, maxMeters, tested } = graph;
  const queue = new TripQueue();
  const lowest = new Map();
  const constraints = new Map([a, ...vertices].map(node => [node.index, tripRadioConstraint(node)]));
  const components = [a, ...vertices].map(node => node.index);
  const component = index => {
    while (components[index] !== index) {
      components[index] = components[components[index]];
      index = components[index];
    }
    return index;
  };
  for (const link of tested.values()) {
    if (link.result.allowed) components[component(link.a.index)] = component(link.b.index);
  }
  const goalComponent = component(b.index);
  // Checking one fewer profile takes precedence over any difference in route cost.
  const profileCost = maxLinks * (2.4 + (maxMeters / 12500) ** 2) + 1;
  const root = { node: a, network: constraints.get(a.index), hops: 0, cost: 0, priority: 0 };
  queue.push(root);
  let slice = performance.now();
  while (queue.items.length) {
    signal.throwIfAborted();
    if (performance.now() - slice > 20) {
      await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      slice = performance.now();
    }
    const state = queue.pop();
    if (state.key && state.cost !== lowest.get(state.key)) continue;
    const from = state.node;
    if (from === b) return { path: pathFromTripState(state), complete: true };
    if (state.hops >= maxLinks) continue;
    const hops = state.hops + 1;
    for (const to of vertices) {
      if (to === from) continue;
      const remaining = to === b ? 0 : tripRemainingCost(to.remaining, maxLinks - hops, maxMeters);
      if (!Number.isFinite(remaining)) continue;
      const network = extendTripRadio(state.network, constraints.get(to.index));
      if (!network || !extendTripRadio(network, constraints.get(b.index))) continue;
      const previous = tested.get(tripLinkKey(graph, from, to));
      if (previous?.result.allowed === false) continue;
      const meters = previous?.meters ?? radioModel.distance(from, to);
      if (meters < 10 || meters > maxMeters) continue;
      const cost = state.cost + 1 + (meters / 12500) ** 2 + (previous?.result.tight ? 1.4 : previous ? 0 : profileCost);
      const label = `${tripNetworkLabel(to.index, network)}|${hops}`;
      if (cost >= (lowest.get(label) ?? Infinity)) continue;
      lowest.set(label, cost);
      const link = previous ?? makeTripLink(graph, from, to, meters);
      const priority = cost + remaining + (component(to.index) === goalComponent ? 0 : profileCost);
      queue.push({ node: to, network, hops, cost, priority, key: label, previous: state, edge: { from, to, link } });
    }
  }
  return { path: [], complete: false };
}

async function evaluateTrip(graph, assess, signal, onProgress, batchLimit = 72) {
  const limit = graph.checked + batchLimit;
  const compatibility = radioCompatibility(graph.a, graph.b);
  if (compatibility.state === 'conflict') {
    return { path: [], rejected: [{ a: graph.a, b: graph.b, meters: graph.a.remaining, result: { reason: compatibility.label, compatibility } }], paused: false, missing: false };
  }
  while (true) {
    signal.throwIfAborted();
    const reachable = checkedTrip(graph, signal);
    if (reachable.complete) return { ...reachable, rejected: graph.rejected };
    const { path, complete } = await bestTrip(graph, signal);
    const pending = path.filter(edge => !edge.link.result).map(edge => edge.link);
    if (complete && !pending.length) return { path, complete, rejected: graph.rejected };
    if (!complete || graph.checked >= limit) {
      return { ...reachable, rejected: graph.rejected, paused: complete && !reachable.complete, missing: graph.rejected.some(link => link.result.missing) };
    }
    const batch = [...new Map(pending.map(link => [link.key, link])).values()].slice(0, Math.min(3, limit - graph.checked));
    await Promise.all(batch.map(async link => {
      try {
        const result = await assess(link, signal);
        signal.throwIfAborted();
        link.result = result;
      } catch {
        signal.throwIfAborted();
        link.result = { allowed: false, missing: true, reason: 'нет данных высот' };
      }
      graph.tested.set(link.key, link);
      graph.checked++;
      if (!link.result.allowed) graph.rejected.push(link);
    }));
    onProgress();
  }
}

function tripProfileCache() {
  const entries = new Map();
  const lifetime = 20 * 60 * 1000;
  const maximum = 2048;

  function scope(settings) {
    return JSON.stringify([settings.linkBudget, settings.includeBuildings, settings.useNodeHeights]);
  }

  function signature(point, height, roof, altitude) {
    return JSON.stringify([point.lng.toFixed(7), point.lat.toFixed(7), height, Boolean(roof), altitude ?? null]);
  }

  function prepare(graph, settings, relayHeight, now = Date.now()) {
    const optionKey = scope(settings);
    const positions = new Map();
    for (const node of [graph.a, ...graph.vertices]) {
      const height = node === graph.a ? settings.heightA : node === graph.b ? settings.heightB : relayHeight;
      const roof = (node === graph.a && settings.roofA) || (node === graph.b && settings.roofB);
      const altitude = settings.useNodeHeights && !roof ? node.altitudeMsl ?? null : null;
      const key = signature(node, height, roof, altitude);
      if (!positions.has(key)) positions.set(key, []);
      positions.get(key).push(node);
    }

    for (const [key, entry] of entries) {
      if (now - entry.time >= lifetime) {
        entries.delete(key);
        continue;
      }
      if (entry.optionKey !== optionKey) continue;
      for (const first of positions.get(entry.first) ?? []) {
        for (const second of positions.get(entry.second) ?? []) {
          const meters = radioModel.distance(first, second);
          if (meters < 10 || meters > graph.maxMeters) continue;
          const compatibility = radioCompatibility(first, second);
          if (compatibility.state === 'conflict' || entry.result.frequency !== (compatibility.frequency ?? settings.frequency)) continue;
          const link = { ...makeTripLink(graph, first, second, meters), result: { ...entry.result, compatibility } };
          if (graph.tested.has(link.key)) continue;
          graph.tested.set(link.key, link);
          graph.reused++;
          if (!link.result.allowed) graph.rejected.push(link);
        }
      }
    }
  }

  function record(start, end, positions, settings, analysis, buildingState, time = Date.now()) {
    const verdict = radioModel.classifyLink(analysis, settings.linkBudget);
    const limited = ['partial', 'limited', 'unavailable'].includes(buildingState);
    const limitNote = verdict.endsWith('fresnel') ? 'Ограничен просвет зоны Френеля' : limited ? 'Неполные данные о зданиях' : '';
    const reason = { blocked: 'рельеф перекрывает луч', 'building-blocked': 'здание перекрывает луч', budget: 'мал запас сигнала' }[verdict];
    const result = { allowed: !reason, tight: Boolean(limitNote), reason, margin: settings.linkBudget - analysis.pathLoss,
      limitNote, frequency: settings.frequency };
    if (buildingState !== 'partial' && buildingState !== 'unavailable') {
      const [first, second] = [start, end].map((point, index) => {
        const roof = index === 0 ? settings.roofA : settings.roofB;
        const height = index === 0 ? settings.heightA : settings.heightB;
        return signature(point, height, roof, settings.useNodeHeights && !roof ? positions[index]?.altitudeMsl : null);
      }).sort();
      const optionKey = scope(settings);
      const key = JSON.stringify([optionKey, settings.frequency, first, second]);
      entries.delete(key);
      entries.set(key, { optionKey, first, second, result, time });
      if (entries.size > maximum) entries.delete(entries.keys().next().value);
    }
    return result;
  }

  return { prepare, record };
}

function bindTripPanel(map, openProfile, framePath, profiles) {
  const status = document.querySelector('#trip-status');
  const detail = document.querySelector('#trip-detail');
  const summary = document.querySelector('#trip-summary');
  const steps = document.querySelector('#trip-steps');
  const failures = document.querySelector('#trip-failures');
  const continueButton = document.querySelector('#trip-continue');
  const frameButton = document.querySelector('#trip-frame');
  const optionPanel = document.querySelector('#trip-options');
  const hopLimit = document.querySelector('#trip-hop-limit');
  const relayHeight = document.querySelector('#trip-relay-height');
  const positionAge = document.querySelector('#trip-position-age');
  const legend = document.querySelector('#trip-legend');
  const form = document.querySelector('#radio-form');
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  const localRun = location.protocol === 'http:' && location.hostname === '127.0.0.1';
  const sourceId = 'trip-route';
  let controller;
  let pending;
  let active = true;
  let endpoints = [null, null];
  let endpointData = [];
  let positions = null;
  let session;

  const empty = { type: 'FeatureCollection', features: [] };
  map.addSource(sourceId, { type: 'geojson', data: empty });
  const lineFilter = ['==', ['geometry-type'], 'LineString'];
  map.addLayer({ id: 'trip-outline', type: 'line', source: sourceId, filter: lineFilter, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
    'line-color': '#102331', 'line-width': 10, 'line-opacity': 0.9,
  } });
  map.addLayer({ id: 'trip-clear', type: 'line', source: sourceId, filter: ['all', lineFilter, ['==', ['get', 'kind'], 'clear']], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
    'line-color': '#79f2ef', 'line-width': 5,
  } });
  map.addLayer({ id: 'trip-tight', type: 'line', source: sourceId, filter: ['all', lineFilter, ['==', ['get', 'kind'], 'tight']], paint: {
    'line-color': '#ffd08a', 'line-width': 5, 'line-dasharray': [2, 1.3],
  } });
  map.addLayer({ id: 'trip-blocked', type: 'line', source: sourceId, filter: ['all', lineFilter, ['==', ['get', 'kind'], 'blocked']], paint: {
    'line-color': '#ff977e', 'line-width': 4, 'line-dasharray': [2, 1.3],
  } });
  map.addLayer({ id: 'trip-node', type: 'circle', source: sourceId, filter: ['==', ['geometry-type'], 'Point'], paint: {
    'circle-radius': 8, 'circle-color': '#12232e', 'circle-stroke-width': 3,
    'circle-stroke-color': ['match', ['get', 'kind'], 'blocked', '#ff977e', '#79f2ef'],
  } });

  function schedule() {
    clearTimeout(pending);
    controller?.abort();
    controller = null;
    session = null;
    summary.hidden = true;
    failures.hidden = true;
    continueButton.hidden = true;
    legend.hidden = true;
    map.getSource(sourceId).setData(empty);
    if (!active) return;
    optionPanel.hidden = !endpoints.every(Boolean);
    if (!localRun) {
      status.textContent = 'Для поиска цепочки откройте start-map.cmd.';
      detail.textContent = 'Прямой профиль доступен во вкладке «Профиль».';
    } else if (!endpoints.every(Boolean)) {
      status.textContent = 'Укажите начало и конец';
      detail.textContent = 'Поставьте A и B на карте или найдите их через поиск.';
    } else if (!positions) {
      status.textContent = 'Ждём позиции ONEmesh';
      detail.textContent = 'Обновление источника доступно во вкладке «Данные».';
    } else if (!form.checkValidity() || !hopLimit.checkValidity() || !relayHeight.checkValidity()) {
      status.textContent = 'Проверьте параметры расчёта';
      detail.textContent = 'Используйте высоту от 0 до 1000 м и лимит от 0 до 7 ретрансляций.';
    } else {
      status.textContent = 'Готовим поиск цепочки…';
      detail.textContent = '';
      pending = setTimeout(calculate, 450);
    }
  }

  function calculate() {
    const [start, end] = endpoints;
    const [startData, endData] = endpointData;
    const length = radioModel.distance(start, end);
    if (length < 10) {
      status.textContent = 'Слишком близкие точки';
      detail.textContent = 'Поставьте A и B на расстоянии от 10 м.';
      return;
    }
    const settings = readRadioSettings(form);
    const knownHeight = relayHeight.valueAsNumber;
    const maxLinks = hopLimit.valueAsNumber + 1;
    const candidates = tripCandidates(positions, positionAge.value, endpointData);
    const minFrequency = [startData, endData, ...candidates].reduce((minimum, node) => {
      const region = node?.defaultChannel && radioRegions.get(node.radioRegion);
      return region ? Math.min(minimum, region[1]) : minimum;
    }, settings.frequency);
    const maxMeters = Math.min(radioModel.maxProfileMeters, radioModel.freeSpaceRange(settings.linkBudget, minFrequency));
    const graph = makeTripGraph(start, end, candidates, endpointData, maxLinks, maxMeters);
    profiles.prepare(graph, settings, knownHeight);
    const nodeData = node => node.id === 'A' ? startData : node.id === 'B' ? endData : node;

    async function assess({ a, b, meters }, signal) {
      const compatibility = radioCompatibility(nodeData(a), nodeData(b));
      const frequency = compatibility.frequency ?? settings.frequency;
      const parameters = { ...settings, frequency, heightA: a.id === 'A' ? settings.heightA : knownHeight,
        heightB: b.id === 'B' ? settings.heightB : knownHeight,
        roofA: a.id === 'A' && settings.roofA, roofB: b.id === 'B' && settings.roofB };
      const samples = await sampleRadioPath(a, b, meters, parameters, signal);
      const data = [nodeData(a), nodeData(b)];
      const analysis = analyzeRadioPath(samples, meters, parameters, data);
      signal.throwIfAborted();
      return { ...profiles.record(a, b, data, parameters, analysis, samples.building.state), compatibility };
    }
    const profileLink = (from, to, result) => {
      const firstIsEndpoint = from.id === 'A';
      const secondIsEndpoint = to.id === 'B';
      openProfile(from, to, [nodeData(from), nodeData(to)], {
        heightA: firstIsEndpoint ? settings.heightA : knownHeight,
        heightB: secondIsEndpoint ? settings.heightB : knownHeight,
        roofA: firstIsEndpoint && settings.roofA,
        roofB: secondIsEndpoint && settings.roofB,
        frequency: result.frequency ?? settings.frequency,
      }, result);
    };

    session = { graph, assess, profileLink, finished: false };
    runSearch(session);
  }

  async function runSearch(search) {
    const { graph, assess, profileLink } = search;
    const request = new AbortController();
    controller = request;
    continueButton.hidden = true;
    try {
      status.textContent = 'Проверяем радиолинии…';
      const progress = () => {
        detail.textContent = `Кандидатов · ${graph.vertices.length - 1}. ${profileProgress(graph)}`;
      };
      progress();
      const result = await evaluateTrip(graph, assess, request.signal, progress);
      request.signal.throwIfAborted();
      search.finished = true;
      search.retryMissing = !result.paused && result.missing;
      continueButton.hidden = !result.paused && !search.retryMissing;
      continueButton.textContent = search.retryMissing ? 'Повторить загрузку рельефа' : 'Продолжить поиск';
      summary.hidden = !result.path.length;
      failures.hidden = true;
      if (result.complete) {
        showRoute(result.path, graph, profileLink);
      } else {
        const remaining = result.path.at(-1)?.to.remaining;
        status.textContent = result.paused ? 'Поиск приостановлен'
          : result.missing ? 'Для части звеньев нет данных высот' : 'Цепочка с текущими настройками не найдена';
        const partial = remaining == null ? '' : ` Проверенный участок · ${result.path.length} зв. До B по прямой · ${format.format(remaining / 1000)} км.`;
        detail.textContent = `${profileProgress(graph)}${partial}`;
        const features = result.path.length ? showRoute(result.path, graph, profileLink, true) : [];
        showFailures(result.rejected, profileLink, features, result.path.at(-1)?.to.id);
      }
    } catch (error) {
      if (!request.signal.aborted) {
        status.textContent = 'Не удалось рассчитать цепочку';
        detail.textContent = 'Проверьте доступность данных о рельефе и параметры радио.';
        console.error(error);
      }
    } finally {
      if (controller === request) controller = null;
    }
  }

  function profileButton(from, to, result, profileLink) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-button trip-leg';
    button.textContent = 'Профиль звена';
    button.setAttribute('aria-label', `Профиль звена ${from.name || from.id} — ${to.name || to.id}`);
    button.addEventListener('click', () => profileLink(from, to, result));
    return button;
  }

  function showFailures(rejected, profileLink, features, frontier) {
    const known = rejected.filter(link => !link.result.missing).sort((a, b) => a.meters - b.meters);
    const endpointConflict = known.find(link => link.a.id === 'A' && link.b.id === 'B' && link.result.compatibility?.state === 'conflict');
    const nearStart = known.find(link => frontier && (link.a.id === frontier || link.b.id === frontier))
      ?? known.find(link => link.a.id === 'A');
    const nearEnd = known.find(link => link.b.id === 'B' && link !== nearStart);
    const examples = endpointConflict ? [endpointConflict] : [nearStart, nearEnd].filter(Boolean);
    if (!examples.length && known.length) examples.push(known[0]);
    failures.hidden = !examples.length;
    failures.replaceChildren(...examples.map(link => {
      for (const coordinates of radioModel.lineGeometry(radioModel.trace(link.a, link.b, 20)).coordinates) {
        features.push({ type: 'Feature', properties: { kind: 'blocked' }, geometry: { type: 'LineString', coordinates } });
      }
      for (const node of [link.a, link.b]) {
        if (node.id === 'A' || node.id === 'B') continue;
        features.push({ type: 'Feature', properties: { kind: 'blocked', nodeId: node.id }, geometry: { type: 'Point', coordinates: [node.lng, node.lat] } });
      }
      const li = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = `${link.a.name || link.a.id} — ${link.b.name || link.b.id}`;
      const cause = document.createElement('small');
      cause.textContent = `${format.format(link.meters / 1000)} км · ${link.result.reason}`;
      li.append(title, cause, profileButton(link.a, link.b, link.result, profileLink));
      return li;
    }));
    map.getSource(sourceId).setData({ type: 'FeatureCollection', features });
    legend.dataset.mode = frontier ? 'partial' : 'failure';
    legend.hidden = !features.length;
  }

  function profileProgress(graph) {
    return `Новых профилей · ${graph.checked}. Из кэша · ${graph.reused}.`;
  }

  function showRoute(path, graph, profileLink, partial = false) {
    const features = [];
    const tight = path.filter(edge => edge.link.result.tight).length;
    const total = path.reduce((sum, edge) => sum + edge.link.meters, 0);
    if (!partial) {
      status.textContent = path.length === 1 ? 'Прямая расчётная линия' : 'Расчётная цепочка найдена';
      detail.textContent = `${format.format(total / 1000)} км по цепочке · звеньев ${path.length} · ретрансляций ${path.length - 1}.`;
    }
    const rows = path.map(({ from, to, link }) => {
      const kind = link.result.tight ? 'tight' : 'clear';
      for (const coordinates of radioModel.lineGeometry(radioModel.trace(from, to, 20)).coordinates) {
        features.push({ type: 'Feature', properties: { kind }, geometry: { type: 'LineString', coordinates } });
      }
      if (to.id !== 'B') features.push({ type: 'Feature', properties: { nodeId: to.id }, geometry: { type: 'Point', coordinates: [to.lng, to.lat] } });
      const li = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = `${from.name || from.id} → ${to.name || to.id}`;
      const metric = document.createElement('small');
      metric.textContent = `${format.format(link.meters / 1000)} км · запас ${format.format(link.result.margin)} дБ · ${format.format(link.result.frequency)} МГц`;
      const note = document.createElement('small');
      note.textContent = [link.result.limitNote, link.result.compatibility.label].filter(Boolean).join(' · ');
      li.dataset.kind = kind;
      li.append(title, metric, note, profileButton(from, to, link.result, profileLink));
      return li;
    });
    steps.replaceChildren(...rows);
    frameButton.onclick = () => framePath([path[0].from, ...path.map(edge => edge.to)]);
    document.querySelector('#trip-evidence').textContent = `${profileProgress(graph)}${tight ? ` С ограничениями · ${tight}.` : ''} Запас оценён в свободном пространстве. Радиоприём не измерялся.`;
    if (!partial) {
      map.getSource(sourceId).setData({ type: 'FeatureCollection', features });
      legend.dataset.mode = 'route';
      legend.hidden = false;
    }
    summary.hidden = false;
    return features;
  }

  form.addEventListener('input', schedule);
  hopLimit.addEventListener('input', schedule);
  relayHeight.addEventListener('input', schedule);
  positionAge.addEventListener('change', schedule);
  continueButton.addEventListener('click', () => {
    if (!session || controller) return;
    if (session.retryMissing) {
      const { graph } = session;
      for (const link of graph.rejected) if (link.result.missing) graph.tested.delete(link.key);
      graph.rejected = graph.rejected.filter(link => !link.result.missing);
    }
    session.finished = false;
    runSearch(session);
  });
  document.querySelector('#trip-profile').addEventListener('click', () => openProfile());
  schedule();
  return {
    setNodes(nodes) { positions = nodes; schedule(); },
    setEndpoints(start, end, metadata) {
      if ([start, end].every((point, index) => point?.lng === endpoints[index]?.lng && point?.lat === endpoints[index]?.lat
        && metadata[index] === endpointData[index])) return;
      endpoints = [start, end];
      endpointData = metadata;
      schedule();
    },
    setActive(show) {
      if (active === show) return;
      active = show;
      for (const id of ['trip-outline', 'trip-clear', 'trip-tight', 'trip-blocked', 'trip-node']) {
        map.setLayoutProperty(id, 'visibility', active ? 'visible' : 'none');
      }
      legend.classList.toggle('mode-hidden', !active);
      if (!active) {
        clearTimeout(pending);
        controller?.abort();
        controller = null;
      } else if (!session) schedule();
      else if (!session.finished) runSearch(session);
    },
  };
}
