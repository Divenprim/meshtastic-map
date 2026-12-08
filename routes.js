function buildDirectedGraph(reports) {
  const graph = new Map();
  for (const report of reports) {
    if (!graph.has(report.from)) graph.set(report.from, []);
    graph.get(report.from).push(report);
  }
  return graph;
}

function shortestDirectedPath(graph, start, end, maxLinks = Infinity, omit = null) {
  if (start === end) return [];
  const queue = [{ id: start, depth: 0 }];
  const seen = new Map([[start, null]]);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const { id, depth } = queue[cursor];
    if (depth >= maxLinks) continue;
    for (const edge of graph.get(id) ?? []) {
      if (seen.has(edge.to) || (omit && edge.from === omit.from && edge.to === omit.to)) continue;
      seen.set(edge.to, edge);
      if (edge.to === end) {
        const path = [];
        for (let step = edge; step; step = seen.get(step.from)) path.push(step);
        return path.reverse();
      }
      queue.push({ id: edge.to, depth: depth + 1 });
    }
  }
  return null;
}

function alternativeDirectedPath(graph, path, maxLinks) {
  let best = null;
  for (const edge of path) {
    const candidate = shortestDirectedPath(graph, path[0].from, path.at(-1).to, maxLinks, edge);
    if (candidate && (!best || candidate.length < best.length)) best = candidate;
  }
  return best;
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
  const age = document.querySelector('#lora-link-age');
  const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  const layerId = 'lora-routes';
  let reports = [];
  let nodes = new Map();
  let nodesByPosition = new Map();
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
    for (const node of positions) {
      const key = positionKey(node.longitude, node.latitude);
      nodesByPosition.set(key, nodesByPosition.has(key) ? '' : node.id);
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

  function render() {
    const [start, end] = endpointInputs.map(select => select.value);
    const maxLinks = limit.valueAsNumber + 1;
    const features = [];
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
        result.hidden = false;
      }
    }
    map.getSource(layerId).setData({ type: 'FeatureCollection', features });
  }

  endpointInputs.forEach((select, index) => select.addEventListener('change', () => {
    const node = nodes.get(select.value);
    setPoint(node ? new maplibregl.LngLat(node.longitude, node.latitude) : null, index, node?.id);
    render();
  }));
  limit.addEventListener('input', render);
  age.addEventListener('change', rebuildGraph);

  return { setData, setPoints };
}
