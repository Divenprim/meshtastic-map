function buildDirectedGraph(reports) {
  const graph = new Map();
  for (const report of reports) {
    if (!graph.has(report.from)) graph.set(report.from, []);
    graph.get(report.from).push(report);
  }
  return graph;
}

function walkDirectedGraph(graph, start, { end, maxLinks = Infinity, omitEdge, omitPositions } = {}) {
  const queue = [start];
  const seen = new Map([[start, { depth: 0, edge: null }]]);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor];
    if (id === end) break;
    const { depth } = seen.get(id);
    if (depth >= maxLinks) continue;
    for (const edge of graph.get(id) ?? []) {
      if (seen.has(edge.to) || omitPositions?.has(edge.to) || edge === omitEdge) continue;
      seen.set(edge.to, { depth: depth + 1, edge });
      queue.push(edge.to);
    }
  }
  return seen;
}

function shortestDirectedPath(graph, start, end, options = {}) {
  const seen = walkDirectedGraph(graph, start, { ...options, end });
  if (!seen.has(end)) return null;
  const path = [];
  for (let step = seen.get(end).edge; step; step = seen.get(step.from).edge) path.push(step);
  return path.reverse();
}

function alternativeDirectedPath(graph, path, maxLinks) {
  let best = null;
  for (const edge of path) {
    const candidate = shortestDirectedPath(graph, path[0].from, path.at(-1).to, { maxLinks, omitEdge: edge });
    if (candidate && (!best || candidate.length < best.length)) best = candidate;
  }
  return best;
}

function criticalRelays(graph, path, maxLinks, nodes, positionsByRadio) {
  const start = path[0].from;
  const end = path.at(-1).to;
  const checked = new Set([nodes.get(start).number, nodes.get(end).number]);
  const critical = [];
  for (const edge of path.slice(0, -1)) {
    const position = nodes.get(edge.to);
    if (checked.has(position.number)) continue;
    checked.add(position.number);
    // A device outside an existing path cannot break that path when removed.
    const omitPositions = positionsByRadio.get(position.number);
    if (!shortestDirectedPath(graph, start, end, { maxLinks, omitPositions })) critical.push(position);
  }
  return critical;
}

function bindRoutePanel(map, setPoint) {
  const panel = document.querySelector('#route-panel');
  const heading = document.querySelector('#route-title');
  const endpointInputs = [document.querySelector('#route-start'), document.querySelector('#route-end')];
  const limit = document.querySelector('#route-hop-limit');
  const status = document.querySelector('#route-status');
  const result = document.querySelector('#route-result');
  const primaryList = document.querySelector('#route-primary');
  const alternativeBlock = document.querySelector('#route-alternative');
  const alternativeList = document.querySelector('#route-alternative-steps');
  const diagnostics = document.querySelector('#route-diagnostics');
  const showReachable = document.querySelector('#route-show-reachable');
  const reachableLabel = document.querySelector('#route-reachable');
  const frontierLabel = document.querySelector('#route-frontier');
  const criticalLabel = document.querySelector('#route-critical');
  const age = document.querySelector('#lora-link-age');
  const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  const numberFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  const layerId = 'lora-routes';
  const diagnosticsId = 'lora-route-diagnostics';
  let reports = [];
  let nodes = new Map();
  let nodesByPosition = new Map();
  let positionsByRadio = new Map();
  let graph = new Map();

  map.addSource(layerId, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: `${layerId}-outline`, type: 'line', source: layerId, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
    'line-color': '#13262d', 'line-width': 7,
  } });
  map.addLayer({ id: `${layerId}-alternative`, type: 'line', source: layerId, filter: ['==', ['get', 'kind'], 'alternative'], paint: {
    'line-color': '#f5ca87', 'line-width': 4, 'line-dasharray': [2, 1.5],
  } });
  map.addLayer({ id: `${layerId}-primary`, type: 'line', source: layerId, filter: ['==', ['get', 'kind'], 'primary'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: {
    'line-color': '#8befff', 'line-width': 4,
  } });
  map.addSource(diagnosticsId, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: `${diagnosticsId}-nodes`, type: 'circle', source: diagnosticsId, paint: {
    'circle-radius': ['match', ['get', 'kind'], 'reachable', 4.5, 8],
    'circle-color': ['match', ['get', 'kind'], 'critical', '#ff977e', 'frontier', '#f5ca87', '#8befff'],
    'circle-stroke-width': 2,
    'circle-stroke-color': '#13262d',
  } });

  function positionKey(lng, lat) {
    const wrap = lng === 180 ? -180 : lng;
    return `${Math.round(wrap * 1e7)},${Math.round(lat * 1e7)}`;
  }

  function nodeForPoint(point) {
    if (!point) return '';
    const key = positionKey(point.coordinates.lng, point.coordinates.lat);
    const explicit = nodes.get(point.routeNodeId);
    if (explicit && positionKey(explicit.longitude, explicit.latitude) === key) return explicit.id;
    return nodesByPosition.get(key) ?? '';
  }

  function setPoints(points) {
    const ids = points.map(nodeForPoint);
    if (ids.every((id, index) => id === endpointInputs[index].value)) return;
    endpointInputs.forEach((select, index) => { select.value = ids[index]; });
    render();
  }

  function rebuildGraph() {
    graph = buildDirectedGraph(reportsInPeriod(reports, age.value));
    render();
  }

  function setData(positions, observations, points, synthetic) {
    reports = observations;
    nodes = new Map(positions.map(node => [node.id, node]));
    nodesByPosition = new Map();
    positionsByRadio = new Map();
    for (const node of positions) {
      const key = positionKey(node.longitude, node.latitude);
      nodesByPosition.set(key, nodesByPosition.has(key) ? '' : node.id);
      if (!positionsByRadio.has(node.number)) positionsByRadio.set(node.number, new Set());
      positionsByRadio.get(node.number).add(node.id);
    }
    panel.hidden = !nodes.size;
    heading.textContent = synthetic ? 'Цепочка по журналу · учебные данные' : 'Цепочка по журналу';
    const sorted = [...positions].sort((a, b) => a.name.localeCompare(b.name, 'ru') || a.number - b.number);
    endpointInputs.forEach((select, index) => {
      const options = sorted.map(node => {
        const coordinates = `${node.latitude.toFixed(5)}, ${node.longitude.toFixed(5)}`;
        return new Option(`${node.name} · ${coordinates}`, node.id);
      });
      select.replaceChildren(new Option('Выбрать узел', ''), ...options);
      select.value = nodeForPoint(points[index]);
    });
    rebuildGraph();
  }

  function renderPath(list, path) {
    const names = [path[0].from, ...path.map(edge => edge.to)];
    list.replaceChildren(...names.map((id, index) => {
      const li = document.createElement('li');
      li.textContent = nodes.get(id).name;
      if (index > 0) {
        const date = document.createElement('small');
        date.textContent = ` · ${dateFormat.format(new Date(path[index - 1].reportedAt))}`;
        li.append(date);
      }
      return li;
    }));
  }

  function feature(edge, kind) {
    const a = nodes.get(edge.from);
    const b = nodes.get(edge.to);
    const from = { lng: a.longitude, lat: a.latitude };
    const to = { lng: b.longitude, lat: b.latitude };
    return {
      type: 'Feature', properties: { kind }, geometry: radioModel.lineGeometry(radioModel.trace(from, to, 20)),
    };
  }

  function nodeFeature(node, kind) {
    return { type: 'Feature', properties: { kind }, geometry: { type: 'Point', coordinates: [node.longitude, node.latitude] } };
  }

  function renderDiagnostics(start, end, maxLinks, hasPath, critical) {
    const source = map.getSource(diagnosticsId);
    diagnostics.hidden = !start || !limit.checkValidity();
    frontierLabel.hidden = true;
    if (diagnostics.hidden) {
      source.setData({ type: 'FeatureCollection', features: [] });
      return;
    }

    const visited = walkDirectedGraph(graph, start, { maxLinks });
    const startNumber = nodes.get(start).number;
    const reachable = [...visited.keys()].map(id => nodes.get(id)).filter(node => node.number !== startNumber);
    const radios = new Set(reachable.map(node => node.number));
    reachableLabel.textContent = `Достижимо из A · ${numberFormat.format(radios.size)}`;

    let nearest = null;
    if (end && start !== end && !hasPath && reachable.length) {
      const target = nodes.get(end);
      const to = { lng: target.longitude, lat: target.latitude };
      let minimumDistance = Infinity;
      for (const node of reachable) {
        const distance = radioModel.distance({ lng: node.longitude, lat: node.latitude }, to);
        if (distance < minimumDistance) {
          nearest = node;
          minimumDistance = distance;
        }
      }
      frontierLabel.hidden = false;
      frontierLabel.textContent = `Ближайшая к B достижимая позиция — ${nearest.name}. До B по прямой ${numberFormat.format(minimumDistance / 1000)} км.`;
    }

    const criticalIds = new Set(critical.map(node => node.id));
    const features = critical.map(node => nodeFeature(node, 'critical'));
    if (showReachable.checked) {
      for (const node of reachable) {
        if (node.id === end || criticalIds.has(node.id)) continue;
        features.push(nodeFeature(node, node === nearest ? 'frontier' : 'reachable'));
      }
    }
    source.setData({ type: 'FeatureCollection', features });
  }

  function render() {
    const [start, end] = endpointInputs.map(select => select.value);
    const maxLinks = limit.valueAsNumber + 1;
    const features = [];
    let critical = [];
    result.hidden = true;
    if (!start || !end || start === end) {
      status.textContent = 'Выберите два разных узла из журнала.';
    } else if (!limit.checkValidity()) {
      status.textContent = 'Лимит ретрансляций — целое число от 0 до 7.';
    } else {
      const path = shortestDirectedPath(graph, start, end);
      if (!path) {
        status.textContent = 'В выбранном периоде цепочка A → B не найдена.';
      } else if (path.length > maxLinks) {
        status.textContent = `Лимит для кратчайшей цепочки — ${path.length - 1}. Текущий лимит — ${maxLinks - 1}.`;
      } else {
        const alternative = alternativeDirectedPath(graph, path, maxLinks);
        status.textContent = `Ретрансляций: ${path.length - 1} из ${maxLinks - 1}.${alternative ? '' : ' Другой цепочки в пределах лимита нет.'}`;
        renderPath(primaryList, path);
        features.push(...path.map(edge => feature(edge, 'primary')));
        alternativeBlock.hidden = !alternative;
        if (alternative) {
          renderPath(alternativeList, alternative);
          features.push(...alternative.map(edge => feature(edge, 'alternative')));
        }
        critical = criticalRelays(graph, path, maxLinks, nodes, positionsByRadio);
        criticalLabel.dataset.critical = String(critical.length > 0);
        criticalLabel.textContent = critical.length
          ? `Критические для A → B · ${critical.map(node => node.name).join(', ')}`
          : path.length === 1 ? 'Прямая связь без промежуточных узлов.'
            : 'Путь сохраняется при потере любого одного промежуточного узла.';
        result.hidden = false;
      }
    }
    map.getSource(layerId).setData({ type: 'FeatureCollection', features });
    renderDiagnostics(start, end, maxLinks, !result.hidden, critical);
  }

  endpointInputs.forEach((select, index) => select.addEventListener('change', () => {
    const node = nodes.get(select.value);
    setPoint(node ? new maplibregl.LngLat(node.longitude, node.latitude) : null, index, node?.id, node?.name, node);
    render();
  }));
  limit.addEventListener('input', render);
  showReachable.addEventListener('change', render);
  age.addEventListener('change', rebuildGraph);

  return { setData, setPoints };
}
