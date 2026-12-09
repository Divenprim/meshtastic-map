function bindPointSearch(selectPoint) {
  const form = document.querySelector('#search-form');
  const input = document.querySelector('#search-query');
  const status = document.querySelector('#search-status');
  const results = document.querySelector('#search-results');
  let nodes = [];
  let request;

  function show(items) {
    results.replaceChildren(...items.map(item => {
      const row = document.createElement('li');
      const label = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = item.name;
      const location = document.createElement('small');
      location.textContent = item.description;
      label.append(name, location);
      row.append(label);
      for (const [index, letter] of ['A', 'B'].entries()) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'preset-button';
        button.textContent = letter;
        button.setAttribute('aria-label', `${item.name} как точка ${letter}`);
        button.addEventListener('click', () => selectPoint(item, index));
        row.append(button);
      }
      return row;
    }));
    results.hidden = !items.length;
  }

  input.addEventListener('input', () => {
    request?.abort();
    status.textContent = '';
    show([]);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const query = input.value.trim().toLocaleLowerCase('ru');
    if (query.length < 2) return;
    request?.abort();
    const next = new AbortController();
    request = next;
    const local = nodes.filter(node => [node.name, node.shortName, `!${Number(node.id).toString(16).padStart(8, '0')}`]
      .some(value => value?.toLocaleLowerCase('ru').includes(query))).slice(0, 5).map(node => ({
      ...node, name: node.name || node.shortName || `Узел ${node.id}`, description: 'Узел ONEmesh', node,
    }));
    show(local);
    if (query.startsWith('!')) {
      status.textContent = local.length ? '' : 'Узел с таким ID не найден.';
      return;
    }
    status.textContent = 'Ищем города…';
    try {
      const params = new URLSearchParams({ name: query, language: 'ru', count: '6' });
      const response = await fetch(`https://geocoding-api.open-meteo.com/v1/search?${params}`,
        { signal: AbortSignal.any([next.signal, AbortSignal.timeout(10000)]) });
      if (!response.ok) throw new Error('Геокодер недоступен');
      const { results: cities = [] } = await response.json();
      next.signal.throwIfAborted();
      const places = cities.filter(city => city.feature_code?.startsWith('PPL') && Number.isFinite(city.latitude) && Number.isFinite(city.longitude))
        .map(city => ({ ...city, description: [city.admin1, city.country].filter(value => value && value !== city.name).join(' · ') || 'Населённый пункт' }));
      show([...places, ...local]);
      status.textContent = local.length || places.length ? '' : 'Ничего не найдено.';
    } catch {
      if (!next.signal.aborted) status.textContent = 'Поиск городов временно недоступен.';
    }
  });
  return { setNodes(positions) { nodes = positions; } };
}

function bindNodeLayer(map, setPoint, onPositions, openProfile) {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return null;

  const status = document.querySelector('#nodes-status');
  const refresh = document.querySelector('#refresh-nodes');
  const visibility = document.querySelector('#show-nodes');
  const layerIds = ['onemesh-nodes', 'onemesh-clusters'];
  const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  const numberFormat = new Intl.NumberFormat('ru-RU');
  const roles = ['CLIENT', 'CLIENT_MUTE', 'ROUTER', 'ROUTER_CLIENT', 'REPEATER', 'TRACKER', 'SENSOR', 'TAK', 'CLIENT_HIDDEN', 'LOST_AND_FOUND', 'TAK_TRACKER', 'ROUTER_LATE', 'CLIENT_BASE'];
  const popup = new maplibregl.Popup({ className: 'node-popup', offset: 10, closeOnClick: false });
  const dateLabel = value => value ? dateFormat.format(new Date(value)) : 'время неизвестно';
  let positionsById = new Map();
  let receptionCount = new Map();

  map.addSource('onemesh', {
    type: 'geojson', data: { type: 'FeatureCollection', features: [] }, cluster: true, clusterRadius: 40, clusterMaxZoom: 12,
  });
  map.addLayer({ id: 'onemesh-clusters', type: 'circle', source: 'onemesh', filter: ['has', 'point_count'], paint: {
    'circle-radius': ['step', ['get', 'point_count'], 13, 30, 17, 200, 21],
    'circle-color': '#3a788c', 'circle-stroke-color': '#12232e', 'circle-stroke-width': 1.5,
  } });
  map.addLayer({ id: 'onemesh-cluster-labels', type: 'symbol', source: 'onemesh', filter: ['has', 'point_count'], layout: {
    'text-field': ['get', 'point_count_abbreviated'], 'text-font': ['Noto Sans Regular'], 'text-size': 12,
  }, paint: { 'text-color': '#ffffff' } });
  map.addLayer({ id: 'onemesh-nodes', type: 'circle', source: 'onemesh', filter: ['!', ['has', 'point_count']], paint: {
    'circle-radius': 5.5,
    'circle-color': ['case', ['==', ['get', 'recent'], true], '#7edcf3', '#8795a7'],
    'circle-stroke-color': '#15232c', 'circle-stroke-width': 1.5,
  } });
  const reportedLinks = bindLinkLayer(map, setPoint, {
    layerId: 'onemesh-neighbor-links', toggle: document.querySelector('#show-links'),
    ageLabel: document.querySelector('#link-age-label'), age: document.querySelector('#link-age'),
    status: document.querySelector('#links-status'), title: 'Отчёты ONEmesh о соседях',
    sourceNote: 'Отчёт о приёме. Транспорт не указан.', color: '#c5b2ff', dash: [2, 1.4], beforeId: 'onemesh-nodes', openProfile,
  });

  for (const layer of layerIds) {
    map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }

  function openNode(feature, longitude) {
    const [lng, lat] = feature.geometry.coordinates;
    const position = new maplibregl.LngLat(lng + 360 * Math.round((longitude - lng) / 360), lat);
    const { id, name, role, positionTime } = feature.properties;
    const metadata = positionsById.get(id);
    const content = document.createElement('div');
    const source = document.createElement('p');
    source.className = 'node-card-source';
    source.textContent = 'Публичная позиция ONEmesh';
    const title = document.createElement('h3');
    title.textContent = name || `Узел ${id}`;
    const hex = Number(id).toString(16).padStart(8, '0');
    const details = document.createElement('dl');
    details.className = 'node-card-data';
    for (const [label, value] of [['ID', `!${hex}`], ['Роль', roles[role] ?? 'Неизвестна'], ['Позиция', dateLabel(positionTime)],
      ['Точность позиции', describeOnemeshPosition(metadata)],
      ['Высота из позиции', Number.isFinite(metadata?.altitudeMsl) ? `${numberFormat.format(metadata.altitudeMsl)} м н.у.м.` : 'Не опубликована'],
      ['Радиорегион', radioRegions.get(metadata?.radioRegion)?.[0] ?? (metadata?.radioRegion ?? 'Не опубликован')],
      ['Пресет', radioPresets[metadata?.modemPreset] ?? (metadata?.modemPreset ?? 'Не опубликован')],
      ['Стандартный канал', metadata?.defaultChannel == null ? 'Неизвестно' : metadata.defaultChannel ? 'Да' : 'Нет'],
      ...(metadata?.channelId ? [['Код канала ONEmesh', metadata.channelId]] : []),
      ['Отчётов приёма за 7 дней', String(receptionCount.get(id) ?? 0)]]) {
      const row = document.createElement('div');
      const key = document.createElement('dt');
      const data = document.createElement('dd');
      key.textContent = label;
      data.textContent = value;
      row.append(key, data);
      details.append(row);
    }
    const actions = document.createElement('div');
    actions.className = 'node-popup-actions';
    ['A', 'B'].forEach((letter, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'preset-button';
      button.textContent = `Точка ${letter}`;
      button.addEventListener('click', () => {
        setPoint(position, index, null, name || `Узел !${hex}`, metadata);
        popup.remove();
      });
      actions.append(button);
    });
    content.append(source, title, details, actions);
    popup.setLngLat(position).setDOMContent(content).addTo(map);
  }

  function handleClick(event) {
    const [feature] = map.queryRenderedFeatures(event.point, { layers: layerIds });
    if (!feature) {
      if (reportedLinks.handleClick(event)) {
        popup.remove();
        return true;
      }
      if (popup.isOpen()) {
        popup.remove();
        return true;
      }
      return reportedLinks.closePopup();
    }
    reportedLinks.closePopup();
    if (feature.properties.cluster) {
      const [lng, lat] = feature.geometry.coordinates;
      const center = [lng + 360 * Math.round((event.lngLat.lng - lng) / 360), lat];
      map.getSource('onemesh').getClusterExpansionZoom(feature.properties.cluster_id)
        .then(zoom => map.easeTo({ center, zoom }))
        .catch(console.error);
      popup.remove();
    } else openNode(feature, event.lngLat.lng);
    return true;
  }

  async function loadNodes() {
    refresh.disabled = true;
    status.textContent = 'Загружаем публичные позиции ONEmesh…';
    try {
      const response = await fetch('/api/nodes', { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`ONEmesh HTTP ${response.status}`);
      const payload = await response.json();
      const nodes = payload.nodes.map(node => ({ ...node, heightSource: 'ONEmesh' }));
      const { neighborReports } = payload;
      const recentFrom = Date.now() - 7 * 86400000;
      positionsById = new Map(nodes.map(node => [node.id, node]));
      receptionCount = new Map();
      for (const report of reportsInPeriod(neighborReports, '7')) {
        receptionCount.set(report.to, (receptionCount.get(report.to) ?? 0) + 1);
      }
      map.getSource('onemesh').setData({ type: 'FeatureCollection', features: nodes.map(node => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [node.longitude, node.latitude] },
        properties: { id: node.id, name: node.name, role: node.role ?? -1, positionTime: node.positionTime ?? '', recent: Date.parse(node.positionTime) >= recentFrom },
      })) });
      document.querySelector('#neighbor-links').hidden = false;
      reportedLinks.setData(nodes, neighborReports);
      onPositions(nodes);
      status.textContent = `${numberFormat.format(nodes.length)} позиций · голубые отмечены за последние 7 дней.`;
    } catch (error) {
      status.textContent = 'Не удалось обновить позиции ONEmesh. Проверьте подключение и повторите загрузку.';
      console.error(error);
    } finally {
      refresh.disabled = false;
    }
  }

  refresh.hidden = false;
  document.querySelector('#nodes-toggle').hidden = false;
  visibility.addEventListener('change', () => {
    for (const layer of [...layerIds, 'onemesh-cluster-labels']) {
      map.setLayoutProperty(layer, 'visibility', visibility.checked ? 'visible' : 'none');
    }
    if (!visibility.checked) popup.remove();
  });
  refresh.addEventListener('click', loadNodes);
  loadNodes();

  return {
    handleClick,
    openById(id, longitude) {
      const node = positionsById.get(id);
      if (!node) return false;
      reportedLinks.closePopup();
      openNode({ geometry: { coordinates: [node.longitude, node.latitude] }, properties: node }, longitude);
      return true;
    },
    closePopup() {
      popup.remove();
      reportedLinks.closePopup();
    },
  };
}
