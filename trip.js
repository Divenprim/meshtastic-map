function tripCandidates(start, end, positions, now = Date.now()) {
  const length = radioModel.distance(start, end);
  const inspected = new Map();
  const cutoff = now - 7 * 86400000;
  const relayRoles = new Set([0, 2, 3, 4, 11, 12]);
  const eligible = positions.filter(node => relayRoles.has(node.role) && Date.parse(node.positionTime) >= cutoff
    && Date.parse(node.positionTime) <= now).map(node => ({ ...node, lng: node.longitude, lat: node.latitude }));
  const anchors = radioModel.trace(start, end, Math.max(2, Math.min(7, Math.ceil(length / 6500))));
  const radius = Math.max(1800, Math.min(9500, length * 0.28));
  for (const point of anchors) {
    const neighbors = eligible.map(node => ({ node, distance: radioModel.distance(point, node) }))
      .filter(({ distance }) => distance <= radius).sort((a, b) => a.distance - b.distance).slice(0, 4);
    for (const { node } of neighbors) inspected.set(node.id, node);
  }
  return [...inspected.values()];
}

function makeTripGraph(start, end, positions, [startData, endData] = []) {
  const length = radioModel.distance(start, end);
  const vertices = [{ ...startData, ...start, id: 'A', name: 'Точка A' }, ...positions, { ...endData, ...end, id: 'B', name: 'Точка B' }];
  const graph = new Map(vertices.map(node => [node.id, []]));
  const relayRange = Math.max(3000, Math.min(26000, length * 0.75));
  for (let i = 0; i < vertices.length - 1; i++) {
    for (let j = i + 1; j < vertices.length; j++) {
      const a = vertices[i];
      const b = vertices[j];
      const meters = radioModel.distance(a, b);
      const direct = a.id === 'A' && b.id === 'B';
      if (meters < 10 || (!direct && meters > relayRange)) continue;
      const cost = 1 + (meters / 12500) ** 2;
      const link = { a, b, meters, cost, result: null };
      graph.get(a.id).push({ from: a, to: b, link });
      if (a.id !== 'A' && b.id !== 'B') graph.get(b.id).push({ from: b, to: a, link });
    }
  }
  return graph;
}

function extendTripRadio(network, node) {
  if (!node.defaultChannel) return network;
  const preset = radioPresets[node.modemPreset];
  const region = radioRegions.get(node.radioRegion);
  if (preset && network.preset && network.preset !== preset) return null;
  const low = Math.max(network.low, region?.[1] ?? -Infinity);
  const high = Math.min(network.high, region?.[2] ?? Infinity);
  if (low >= high) return null;
  return { low, high, preset: network.preset ?? preset };
}

function bestTrip(graph, maxLinks, checkedOnly = false) {
  const first = graph.get('A')[0]?.from;
  if (!first) return null;
  const network = extendTripRadio({ low: -Infinity, high: Infinity }, first);
  let frontier = new Map([['A', { id: 'A', cost: 0, path: [], network }]]);
  let best = null;
  for (let depth = 1; depth <= maxLinks && frontier.size; depth++) {
    const next = new Map();
    for (const state of frontier.values()) {
      for (const edge of graph.get(state.id)) {
        const { link, to } = edge;
        if (link.result?.allowed === false || (checkedOnly && !link.result)) continue;
        const network = extendTripRadio(state.network, to);
        if (!network) continue;
        const cost = state.cost + link.cost + (link.result ? (link.result.tight ? 1.4 : 0) : 0.2);
        const key = `${to.id}|${network.low}|${network.high}|${network.preset ?? ''}`;
        const previous = to.id === 'B' ? best : next.get(key);
        if (previous && previous.cost <= cost) continue;
        const candidate = { id: to.id, cost, path: [...state.path, edge], network };
        if (to.id === 'B') best = candidate;
        else next.set(key, candidate);
      }
    }
    frontier = next;
  }
  return best?.path ?? null;
}

async function evaluateTrip(graph, maxLinks, assess, signal, onProgress, maximum = 36) {
  let checked = 0;
  const rejected = [];
  for (const edges of graph.values()) {
    for (const { link } of edges) {
      if (link.result) continue;
      const compatibility = radioCompatibility(link.a, link.b);
      if (compatibility.state !== 'conflict') continue;
      link.result = { allowed: false, reason: compatibility.label, compatibility };
      rejected.push(link);
    }
  }
  while (true) {
    signal.throwIfAborted();
    const path = bestTrip(graph, maxLinks);
    if (!path) return { path: null, checked, rejected };
    const pending = path.filter(edge => !edge.link.result);
    if (!pending.length) return { path, checked, rejected };
    if (checked >= maximum) return { path: null, checked, rejected };
    const batch = pending.slice(0, Math.min(3, maximum - checked));
    await Promise.all(batch.map(async ({ link }) => {
      try {
        link.result = await assess(link, signal);
      } catch {
        signal.throwIfAborted();
        link.result = { allowed: false, reason: 'нет данных для расчёта' };
      }
      if (!link.result.allowed) rejected.push(link);
    }));
    checked += batch.length;
    onProgress(checked);
    const checkedPath = bestTrip(graph, maxLinks, true);
    if (checkedPath) return { path: checkedPath, checked, rejected };
  }
}

function bindTripPanel(map, openProfile) {
  const status = document.querySelector('#trip-status');
  const detail = document.querySelector('#trip-detail');
  const summary = document.querySelector('#trip-summary');
  const steps = document.querySelector('#trip-steps');
  const failures = document.querySelector('#trip-failures');
  const optionPanel = document.querySelector('#trip-options');
  const hopLimit = document.querySelector('#trip-hop-limit');
  const relayHeight = document.querySelector('#trip-relay-height');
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
    summary.hidden = true;
    failures.hidden = true;
    legend.hidden = true;
    map.getSource(sourceId).setData(empty);
    if (!active) return;
    optionPanel.hidden = !endpoints.every(Boolean);
    if (!localRun) {
      status.textContent = 'Для поиска цепочки откройте start-map.cmd.';
      detail.textContent = 'Прямой профиль доступен во вкладке «Профиль».';
    } else if (!endpoints.every(Boolean)) {
      status.textContent = 'Укажите начало и конец';
      detail.textContent = 'Поставьте A и B на карте или откройте контрольную пару.';
    } else if (!positions) {
      status.textContent = 'Ждём позиции ONEmesh';
      detail.textContent = 'Обновление источника доступно во вкладке «Данные».';
    } else if (!form.checkValidity() || !hopLimit.checkValidity() || !relayHeight.checkValidity()) {
      status.textContent = 'Проверьте параметры расчёта';
      detail.textContent = 'Используйте высоту от 0 до 1000 м и лимит от 0 до 7 ретрансляций.';
    } else {
      status.textContent = 'Подбираем узлы вдоль трассы…';
      detail.textContent = '';
      pending = setTimeout(calculate, 450);
    }
  }

  async function calculate() {
    const [start, end] = endpoints;
    const [startData, endData] = endpointData;
    const length = radioModel.distance(start, end);
    if (length < 10 || length > 120000) {
      status.textContent = 'Оценка цепочки доступна от 10 м до 120 км';
      detail.textContent = 'Для более длинной прямой трассы откройте «Профиль».';
      return;
    }
    const request = new AbortController();
    controller = request;
    const settings = readRadioSettings(form);
    const knownHeight = relayHeight.valueAsNumber;
    const candidates = tripCandidates(start, end, positions);
    const graph = makeTripGraph(start, end, candidates, endpointData);
    const maxLinks = hopLimit.valueAsNumber + 1;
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
      const limitedBuildings = ['partial', 'limited', 'unavailable'].includes(samples.building.state);
      const limitNote = analysis.clearance < 0 ? 'Ограничен просвет зоны Френеля' : limitedBuildings ? 'Неполные данные о зданиях' : '';
      const reason = analysis.opticalClearance <= 0 ? 'перекрыт луч' : margin < 0 ? 'мал запас сигнала' : '';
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

    try {
      status.textContent = 'Проверяем радиолинии…';
      detail.textContent = `Позиций узлов рядом с трассой · ${candidates.length}.`;
      const result = await evaluateTrip(graph, maxLinks, assess, request.signal, checked => {
        if (!request.signal.aborted) detail.textContent = `Узлов-кандидатов · ${candidates.length}. Рассчитано профилей · ${checked}.`;
      });
      request.signal.throwIfAborted();
      if (!result.path) {
        const rejectedA = result.rejected.filter(link => link.a.id === 'A').length;
        const rejectedB = result.rejected.filter(link => link.b.id === 'B').length;
        status.textContent = 'Цепочка в проверенных вариантах не найдена';
        detail.textContent = `Рассчитано профилей · ${result.checked}. Отклонено у A · ${rejectedA}, у B · ${rejectedB}.`;
        showFailures(result.rejected, profileLink);
        return;
      }
      showRoute(result.path, result.checked, profileLink);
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

  function showFailures(rejected, profileLink) {
    const known = rejected.filter(link => link.result.reason !== 'нет данных для расчёта').sort((a, b) => a.meters - b.meters);
    const endpointConflict = known.find(link => link.a.id === 'A' && link.b.id === 'B' && link.result.compatibility?.state === 'conflict');
    const nearStart = known.find(link => link.a.id === 'A');
    const nearEnd = known.find(link => link.b.id === 'B' && link !== nearStart);
    const examples = endpointConflict ? [endpointConflict] : [nearStart, nearEnd].filter(Boolean);
    if (!examples.length && known.length) examples.push(known[0]);
    failures.hidden = !examples.length;
    if (!examples.length) return;
    const features = [];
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
    legend.dataset.mode = 'failure';
    legend.hidden = false;
  }

  function showRoute(path, checked, profileLink) {
    const features = [];
    const tight = path.filter(edge => edge.link.result.tight).length;
    const total = path.reduce((sum, edge) => sum + edge.link.meters, 0);
    status.textContent = path.length === 1 ? 'Прямая расчётная линия' : 'Расчётная цепочка найдена';
    detail.textContent = `${format.format(total / 1000)} км по цепочке · звеньев ${path.length} · ретрансляций ${path.length - 1}.`;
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
    document.querySelector('#trip-evidence').textContent = `Рассчитано профилей · ${checked}.${tight ? ` С ограничениями · ${tight}.` : ''} Запас оценён в свободном пространстве. Радиоприём не измерялся.`;
    map.getSource(sourceId).setData({ type: 'FeatureCollection', features });
    legend.dataset.mode = 'route';
    legend.hidden = false;
    summary.hidden = false;
  }

  form.addEventListener('input', schedule);
  hopLimit.addEventListener('input', schedule);
  relayHeight.addEventListener('input', schedule);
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
      schedule();
    },
  };
}
