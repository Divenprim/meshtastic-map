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
  return { a, b, vertices, maxLinks, maxMeters, tested: new Map(), checked: 0, rejected: [] };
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

async function bestTrip(graph, signal, testedOnly = false) {
  const { a, b, vertices, maxLinks, maxMeters, tested } = graph;
  const queue = new TripQueue();
  const lowest = new Map();
  const constraints = new Map([a, ...vertices].map(node => [node.index, tripRadioConstraint(node)]));
  const testedNeighbors = new Map();
  if (testedOnly) {
    for (const link of tested.values()) {
      if (!link.result.allowed) continue;
      for (const [from, to] of [[link.a, link.b], [link.b, link.a]]) {
        if (from === b || to === a) continue;
        if (!testedNeighbors.has(from.index)) testedNeighbors.set(from.index, []);
        testedNeighbors.get(from.index).push(to);
      }
    }
  }
  const root = { node: a, network: constraints.get(a.index), hops: 0, cost: 0, priority: 0 };
  queue.push(root);
  let closest = root;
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
    if (from.remaining < closest.node.remaining) closest = state;
    if (state.hops >= maxLinks) continue;
    const hops = state.hops + 1;
    for (const to of testedOnly ? testedNeighbors.get(from.index) ?? [] : vertices) {
      if (to === from) continue;
      const remaining = to === b || testedOnly ? 0 : tripRemainingCost(to.remaining, maxLinks - hops, maxMeters);
      if (!Number.isFinite(remaining)) continue;
      const network = extendTripRadio(state.network, constraints.get(to.index));
      if (!network || !extendTripRadio(network, constraints.get(b.index))) continue;
      const [first, second] = from.index < to.index ? [from, to] : [to, from];
      const key = first.index * (vertices.length + 1) + second.index;
      const previous = tested.get(key);
      if (previous?.result.allowed === false) continue;
      const meters = previous?.meters ?? radioModel.distance(from, to);
      if (meters < 10 || meters > maxMeters) continue;
      const cost = state.cost + 1 + (meters / 12500) ** 2 + (previous?.result.tight ? 1.4 : previous ? 0 : 0.2);
      const label = `${to.index}|${hops}|${network.low}|${network.high}|${network.preset ?? ''}`;
      if (cost >= (lowest.get(label) ?? Infinity)) continue;
      lowest.set(label, cost);
      // Keep A at the start and B at the end for their separate antenna settings.
      const link = previous ?? { key, a: from === a || to === b ? from : first, b: from === a || to === b ? to : second, meters };
      queue.push({ node: to, network, hops, cost, priority: cost + remaining, key: label, previous: state, edge: { from, to, link } });
    }
  }
  return { path: testedOnly ? pathFromTripState(closest) : [], complete: false };
}

async function evaluateTrip(graph, assess, signal, onProgress, batchLimit = 72) {
  const limit = graph.checked + batchLimit;
  const compatibility = radioCompatibility(graph.a, graph.b);
  if (compatibility.state === 'conflict') {
    return { path: [], rejected: [{ a: graph.a, b: graph.b, meters: graph.a.remaining, result: { reason: compatibility.label, compatibility } }], paused: false, missing: false };
  }
  while (true) {
    signal.throwIfAborted();
    const { path, complete } = await bestTrip(graph, signal);
    const pending = path.filter(edge => !edge.link.result).map(edge => edge.link);
    if (complete && !pending.length) return { path, complete, rejected: graph.rejected };
    if (!complete || graph.checked >= limit) {
      const reachable = await bestTrip(graph, signal, true);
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
    onProgress(graph.checked);
    const checkedPath = await bestTrip(graph, signal, true);
    if (checkedPath.complete) return { ...checkedPath, rejected: graph.rejected };
  }
}

function bindTripPanel(map, openProfile, framePath) {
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
    const nodeData = node => node.id === 'A' ? startData : node.id === 'B' ? endData : node;

    async function assess({ a, b, meters }, signal) {
      const compatibility = radioCompatibility(nodeData(a), nodeData(b));
      const frequency = compatibility.frequency ?? settings.frequency;
      const parameters = { ...settings, frequency, heightA: a.id === 'A' ? settings.heightA : knownHeight,
        heightB: b.id === 'B' ? settings.heightB : knownHeight,
        roofA: a.id === 'A' && settings.roofA, roofB: b.id === 'B' && settings.roofB };
      const samples = await sampleRadioPath(a, b, meters, parameters, signal);
      const analysis = analyzeRadioPath(samples, meters, parameters, [a.id === 'A' ? startData : a, b.id === 'B' ? endData : b]);
      const margin = parameters.linkBudget - analysis.pathLoss;
      const verdict = radioModel.classifyLink(analysis, parameters.linkBudget);
      const limitedBuildings = ['partial', 'limited', 'unavailable'].includes(samples.building.state);
      const limitNote = verdict.endsWith('fresnel') ? 'Ограничен просвет зоны Френеля' : limitedBuildings ? 'Неполные данные о зданиях' : '';
      const reason = { blocked: 'рельеф перекрывает луч', 'building-blocked': 'здание перекрывает луч', budget: 'мал запас сигнала' }[verdict];
      return { allowed: !reason, tight: Boolean(limitNote), reason, margin, limitNote, compatibility, frequency };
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
      const progress = checked => {
        detail.textContent = `Кандидатов · ${graph.vertices.length - 1}. Рассчитано профилей · ${checked}.`;
      };
      progress(graph.checked);
      const result = await evaluateTrip(graph, assess, request.signal, progress);
      request.signal.throwIfAborted();
      search.finished = true;
      search.retryMissing = !result.paused && result.missing;
      continueButton.hidden = !result.paused && !search.retryMissing;
      continueButton.textContent = search.retryMissing ? 'Повторить загрузку рельефа' : 'Продолжить поиск';
      summary.hidden = !result.path.length;
      failures.hidden = true;
      if (result.complete) {
        showRoute(result.path, graph.checked, profileLink);
      } else {
        const remaining = result.path.at(-1)?.to.remaining;
        status.textContent = result.paused ? 'Поиск приостановлен'
          : result.missing ? 'Для части звеньев нет данных высот' : 'Цепочка с текущими настройками не найдена';
        const partial = remaining == null ? '' : ` Проверенный участок · ${result.path.length} зв. До B по прямой · ${format.format(remaining / 1000)} км.`;
        detail.textContent = `Рассчитано профилей · ${graph.checked}.${partial}`;
        const features = result.path.length ? showRoute(result.path, graph.checked, profileLink, true) : [];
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

  function showRoute(path, checked, profileLink, partial = false) {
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
    document.querySelector('#trip-evidence').textContent = `Рассчитано профилей · ${checked}.${tight ? ` С ограничениями · ${tight}.` : ''} Запас оценён в свободном пространстве. Радиоприём не измерялся.`;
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
