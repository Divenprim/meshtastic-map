function bindNodeLayer(map, setPoint, onPositions) {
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
    sourceNote: 'Транспорт не указан.', color: '#c5b2ff', dash: [2, 1.4], beforeId: 'onemesh-nodes',
  });

  for (const layer of layerIds) {
    map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }

  function openNode(feature, longitude) {
    const [lng, lat] = feature.geometry.coordinates;
    const position = new maplibregl.LngLat(lng + 360 * Math.round((longitude - lng) / 360), lat);
    const { id, name, role, positionTime } = feature.properties;
    const content = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = name || `Узел ${id}`;
    const details = document.createElement('p');
    const hex = Number(id).toString(16).padStart(8, '0');
    details.textContent = `!${hex} · ${roles[role] ?? 'роль неизвестна'}`;
    const timestamp = document.createElement('p');
    timestamp.textContent = `Позиция · ${dateLabel(positionTime)}`;
    const actions = document.createElement('div');
    actions.className = 'node-popup-actions';
    ['A', 'B'].forEach((letter, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'text-button';
      button.textContent = `Выбрать как ${letter}`;
      button.addEventListener('click', () => {
        setPoint(position, index);
        popup.remove();
      });
      actions.append(button);
    });
    content.append(title, details, timestamp, actions);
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
      const { nodes, neighborReports } = await response.json();
      const recentFrom = Date.now() - 7 * 86400000;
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
    closePopup() {
      popup.remove();
      reportedLinks.closePopup();
    },
  };
}
