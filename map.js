const statusMessage = document.querySelector('#map-status');
const instructions = document.querySelector('#instructions');
const pointButtons = [...document.querySelectorAll('.point')];
const pointLabels = ['A', 'B'];
const pointReadouts = [document.querySelector('#point-a'), document.querySelector('#point-b')];
const clearButton = document.querySelector('#clear');
const centerButton = document.querySelector('#use-center');
const russiaButton = document.querySelector('#russia');
const worldButton = document.querySelector('#world');
const buildingsButton = document.querySelector('#buildings-3d');
const modeButtons = [...document.querySelectorAll('[data-mode]')];
const workspaces = [...document.querySelectorAll('[data-workspace]')];
const distance = document.querySelector('#distance');
const distanceValue = document.querySelector('#distance-value');
const points = [null, null];
const coordinateFormat = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const distanceFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const checkedProfiles = tripProfileCache();
const radioProfile = bindRadioProfile(checkedProfiles.record);
let activePoint = 0;

function describePoint({ lat, lng }) {
  return `${coordinateFormat.format(lat)}°; ${coordinateFormat.format(lng)}°`;
}

function renderPoints() {
  pointButtons.forEach((button, index) => {
    const point = points[index];
    button.setAttribute('aria-pressed', String(index === activePoint));
    pointReadouts[index].textContent = point ? point.name || describePoint(point.coordinates) : 'Выбрать на карте';
  });

  const letter = pointLabels[activePoint];
  instructions.textContent = points.every(Boolean)
    ? 'Перетаскивайте маркеры A и B на карте.'
    : `Нажмите на карту, чтобы поставить точку ${letter}.`;
  clearButton.disabled = !points.some(Boolean);
  distance.hidden = !points.every(Boolean);

  if (!distance.hidden) {
    const meters = radioModel.distance(points[0].coordinates, points[1].coordinates);
    distanceValue.textContent = meters < 999.5 ? `${distanceFormat.format(Math.round(meters))} м` : `${distanceFormat.format(meters / 1000)} км`;
  } else {
    distanceValue.textContent = '';
  }
}

function startMap() {
  const russiaBounds = [[18, 40], [193, 82]];
  const worldView = { center: [20, 23], zoom: 0.6, pitch: 0, bearing: 0 };
  const map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/fiord',
    center: [105, 64],
    zoom: 1.8,
    maxPitch: 60,
    attributionControl: { compact: true },
  });

  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.doubleClickZoom.disable();
  map.dragRotate.disable();
  map.touchZoomRotate.disableRotation();
  let routePanel;
  let accessPanel;
  let coveragePanel;
  let tripPanel;
  let tripPreview;
  let choosingCoverageOrigin = false;
  let journalMode = false;
  let mode = 'trip';
  const journalButton = document.querySelector('#trip-source');
  const journalPanel = document.querySelector('#route-panel');
  const previewPanel = document.querySelector('#profile-trip-link');

  function drawProfileLine(start, end) {
    const features = start && end ? [{
      type: 'Feature', properties: {}, geometry: radioModel.lineGeometry(radioModel.trace(start, end, 100)),
    }] : [];
    map.getSource('radio-path').setData({ type: 'FeatureCollection', features });
  }

  function framePath(positions) {
    let longitude = positions[0].lng;
    const bounds = new maplibregl.LngLatBounds();
    for (const point of positions) {
      longitude = point.lng + 360 * Math.round((longitude - point.lng) / 360);
      bounds.extend([longitude, point.lat]);
    }
    const padding = matchMedia('(max-width: 720px)').matches ? { top: 72, right: 24, bottom: 112, left: 24 } : 48;
    map.fitBounds(bounds, { padding, maxZoom: 15, duration: 450 });
  }

  function updatePath() {
    const [start, end] = points.map(point => point?.coordinates);
    const [positionA, positionB] = points.map(point => point?.positionData);
    drawProfileLine(start, end);
    radioProfile.setEndpoints(start, end, [positionA, positionB]);
    routePanel.setPoints(points);
    accessPanel.setOrigin(start, positionA);
    coveragePanel.setOrigin(start, positionA);
    tripPanel.setEndpoints(start, end, [positionA, positionB]);
    document.querySelector('#profile-placeholder').hidden = Boolean(start && end);
    renderPoints();
    showCoverageInstructions();
  }

  function showCoverageInstructions() {
    if (mode !== 'coverage') return;
    instructions.textContent = !points[0] || choosingCoverageOrigin ? 'Нажмите на карту, чтобы поставить точку A.'
      : 'Нажмите на зону для профиля. Перетащите A или нажмите «Откуда», чтобы выбрать новый центр.';
  }

  function setPoint(location, index = activePoint, routeNodeId = null, name = '', positionData = null) {
    activePoint = index;
    const previous = points[index];
    if (!location) {
      previous?.marker.remove();
      points[index] = null;
      updatePath();
      return;
    }
    const coordinates = location.wrap();
    if (previous) {
      previous.marker.setLngLat(coordinates);
      previous.coordinates = coordinates;
      previous.routeNodeId = routeNodeId;
      previous.name = name;
      previous.positionData = positionData;
    } else {
      const element = document.createElement('span');
      element.className = 'map-marker';
      element.dataset.point = index;
      element.textContent = pointLabels[index];
      element.setAttribute('aria-hidden', 'true');
      const marker = new maplibregl.Marker({ element, draggable: true, clickTolerance: 4 }).setLngLat(coordinates).addTo(map);
      const point = { coordinates, marker, routeNodeId, name, positionData };
      points[index] = point;
      element.addEventListener('click', event => event.stopPropagation());
      const updateDraggedPoint = () => {
        const next = marker.getLngLat().wrap();
        if (next.lng === point.coordinates.lng && next.lat === point.coordinates.lat) return;
        point.coordinates = next;
        point.routeNodeId = null;
        point.name = '';
        point.positionData = null;
        updatePath();
      };
      marker.on('drag', updateDraggedPoint);
      marker.on('dragend', updateDraggedPoint);
      if (!points[1 - index] && mode !== 'coverage') activePoint = 1 - index;
    }
    updatePath();
  }

  function showRussia(duration) {
    if (buildingsButton.getAttribute('aria-pressed') === 'true') setBuildingView(false);
    map.setProjection({ type: 'mercator' });
    map.fitBounds(russiaBounds, { padding: 32, duration });
  }

  function setBuildingView(show) {
    buildingsButton.setAttribute('aria-pressed', String(show));
    map.setLayoutProperty('buildings-3d', 'visibility', show ? 'visible' : 'none');
    if (!show) {
      map.setPitch(0);
      return;
    }
    const origin = points[0]?.coordinates;
    const center = origin ?? map.getCenter();
    const zoom = origin || map.getZoom() >= 11 ? Math.max(map.getZoom(), 15) : map.getZoom();
    map.easeTo({ center, zoom, pitch: 52 });
  }

  function setMode(nextMode) {
    if (tripPreview && nextMode !== 'profile') {
      for (const marker of tripPreview.markers) marker.remove();
      map.jumpTo(tripPreview.camera);
      tripPreview = null;
      previewPanel.hidden = true;
      document.querySelector('.workspace').classList.remove('previewing-trip');
      updatePath();
    }
    mode = nextMode;
    document.querySelector('.workspace').classList.toggle('coverage-mode', mode === 'coverage');
    document.querySelector('#points-title').textContent = mode === 'coverage' ? 'Центр области' : 'Точки A и B';
    if (mode === 'coverage') activePoint = 0;
    choosingCoverageOrigin = false;
    renderPoints();
    showCoverageInstructions();
    radioProfile.setActive(mode === 'profile');
    for (const button of modeButtons) button.setAttribute('aria-pressed', String(mode === button.dataset.mode));
    for (const workspace of workspaces) workspace.classList.toggle('mode-hidden', !workspace.dataset.workspace.split(' ').includes(mode));
    const show = (ids, value) => {
      for (const id of ids) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', value ? 'visible' : 'none');
    };
    show(['radio-path'], mode === 'profile');
    show(['onemesh-access-estimates'], mode === 'profile' && !tripPreview);
    show(['onemesh-nodes'], ['profile', 'data'].includes(mode) && document.querySelector('#show-nodes').checked);
    show(['onemesh-clusters', 'onemesh-cluster-labels'], mode === 'data' && document.querySelector('#show-nodes').checked);
    show(['onemesh-neighbor-links'], mode === 'data' && document.querySelector('#show-links').checked);
    show(['direct-lora-links'], (mode === 'data' || (mode === 'trip' && journalMode)) && document.querySelector('#show-lora-links').checked);
    show(['lora-routes-outline', 'lora-routes-primary', 'lora-routes-alternative', 'lora-route-diagnostics-nodes'], mode === 'trip' && journalMode);
    journalPanel.classList.toggle('journal-closed', !journalMode);
    document.querySelector('#trip-panel').classList.toggle('journal-open', journalMode);
    journalButton.textContent = journalMode ? 'К расчётному маршруту' : 'По журналу LoRa';
    journalButton.setAttribute('aria-expanded', String(journalMode && mode === 'trip'));
    tripPanel.setActive(mode === 'trip' && !journalMode);
    coveragePanel.setActive(mode === 'coverage');
    document.querySelector('.panel').scrollTop = 0;
  }

  function openTraceProfile(from, to, metadata, antennaSettings, result, returnMode = 'trip') {
    if (!from) {
      setMode('profile');
      return;
    }
    const camera = { center: map.getCenter(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing(), padding: map.getPadding() };
    const markers = [from, to].map((node, index) => {
      const element = document.createElement('span');
      element.className = 'map-marker preview-marker';
      element.dataset.point = index;
      element.textContent = pointLabels[index];
      element.setAttribute('aria-hidden', 'true');
      return new maplibregl.Marker({ element }).setLngLat(node).addTo(map);
    });
    tripPreview = { camera, markers, returnMode };
    document.querySelector('.workspace').classList.add('previewing-trip');
    setMode('profile');
    drawProfileLine(from, to);
    radioProfile.setEndpoints(from, to, metadata, antennaSettings);
    document.querySelector('#profile-trip-title').textContent = `${from.name || from.id} → ${to.name || to.id}`;
    document.querySelector('#profile-trip-note').textContent = result.reason || result.compatibility?.label || '';
    document.querySelector('#profile-trip-back').textContent = returnMode === 'coverage' ? 'Вернуться к покрытию' : 'Вернуться к маршруту';
    previewPanel.hidden = false;
    framePath([from, to]);
    previewPanel.scrollIntoView({ block: 'nearest' });
  }

  let ready = false;
  map.on('error', () => {
    if (!ready) statusMessage.textContent = 'Не удалось загрузить карту. Проверьте подключение и обновите страницу.';
  });

  map.once('load', () => {
    map.addLayer({ id: 'buildings-3d', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 14,
      filter: ['!=', ['get', 'hide_3d'], true], layout: { visibility: 'none' }, paint: {
        'fill-extrusion-color': '#607f90', 'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 0],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0], 'fill-extrusion-opacity': 0.85,
      } }, map.getStyle().layers.find(layer => layer.type === 'symbol')?.id);
    const openLinkProfile = observation => {
      setMode('profile');
      radioProfile.setObservation(observation);
      document.querySelector('#radio-panel').scrollIntoView({ block: 'nearest' });
    };
    const search = bindPointSearch((item, index) => {
      const selected = new maplibregl.LngLat(item.longitude, item.latitude);
      if (mode === 'coverage') choosingCoverageOrigin = false;
      setPoint(selected, index, null, item.name, item.node ?? null);
      const other = points[1 - index];
      if (mode === 'coverage') coveragePanel.frame();
      else if (other) framePath([selected, other.coordinates]);
      else map.easeTo({ center: selected, zoom: 12 });
      document.querySelector('#point-search').open = false;
      pointButtons[index].focus({ preventScroll: true });
    });
    accessPanel = bindAccessPanel(map, (position, node) => setPoint(position, 1, null, node.name, node), checkedProfiles.record);
    const nodes = bindNodeLayer(map, setPoint, positions => {
      accessPanel.setNodes(positions);
      tripPanel.setNodes(positions);
      coveragePanel.setNodes(positions);
      search.setNodes(positions);
    }, openLinkProfile);
    map.addSource('radio-path', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'radio-path', type: 'line', source: 'radio-path', paint: {
      'line-color': '#f5ca87', 'line-width': 3, 'line-dasharray': [2, 1.4],
    } });
    routePanel = bindRoutePanel(map, setPoint);
    const radioLogs = bindRadioLogs(map, setPoint, (positions, reports, synthetic) => {
      routePanel.setData(positions, reports, points, synthetic);
      journalButton.hidden = !reports.length;
      journalMode = Boolean(reports.length);
      if (journalMode) setMode('trip');
    }, openLinkProfile);
    tripPanel = bindTripPanel(map, openTraceProfile, framePath, checkedProfiles);
    coveragePanel = bindCoveragePanel(map, (from, to, data, settings, name, reason) => {
      openTraceProfile({ ...from, name }, { ...to, name: 'Точка на карте' }, [data, null], settings, { reason }, 'coverage');
    }, framePath, checkedProfiles);
    journalButton.addEventListener('click', () => {
      journalMode = !journalMode;
      setMode('trip');
    });
    document.querySelector('#profile-trip-back').addEventListener('click', () => {
      const returnMode = tripPreview?.returnMode ?? 'trip';
      setMode(returnMode);
      document.querySelector(`#${returnMode}-panel`).scrollIntoView({ block: 'nearest' });
    });
    setMode('trip');
    ready = true;
    showRussia(0);
    statusMessage.hidden = true;
    for (const button of [...pointButtons, centerButton, russiaButton, worldButton, buildingsButton]) button.disabled = false;
    map.on('click', event => {
      if (tripPreview) return;
      if (mode === 'coverage') {
        if (!choosingCoverageOrigin && coveragePanel.handleClick(event)) return;
        choosingCoverageOrigin = false;
        setPoint(event.lngLat, 0);
        coveragePanel.frame();
        return;
      }
      if (mode === 'trip' && !journalMode) {
        const [node] = map.queryRenderedFeatures(event.point, { layers: ['trip-node'] });
        if (node && nodes?.openById(node.properties.nodeId, event.lngLat.lng)) return;
      }
      if ((mode === 'data' || (mode === 'trip' && journalMode)) && radioLogs.handleClick(event)) {
        nodes?.closePopup();
        return;
      }
      if (!nodes?.handleClick(event)) setPoint(event.lngLat);
    });
    modeButtons.forEach(button => button.addEventListener('click', () => {
      nodes?.closePopup();
      setMode(button.dataset.mode);
      if (mode === 'coverage') coveragePanel.frame();
    }));
    centerButton.addEventListener('click', () => {
      if (mode !== 'coverage') {
        setPoint(map.getCenter());
        return;
      }
      choosingCoverageOrigin = false;
      setPoint(map.getCenter(), 0);
      coveragePanel.frame();
    });
    russiaButton.addEventListener('click', () => showRussia(850));
    buildingsButton.addEventListener('click', () => setBuildingView(buildingsButton.getAttribute('aria-pressed') !== 'true'));
    worldButton.addEventListener('click', () => {
      if (buildingsButton.getAttribute('aria-pressed') === 'true') setBuildingView(false);
      map.setProjection({ type: 'globe' });
      map.flyTo(worldView);
    });
  });

  pointButtons.forEach((button, index) => {
    button.addEventListener('click', () => {
      activePoint = index;
      if (mode === 'coverage') choosingCoverageOrigin = true;
      renderPoints();
      showCoverageInstructions();
    });
  });

  clearButton.addEventListener('click', () => {
    points.forEach(point => point?.marker.remove());
    points.fill(null);
    activePoint = 0;
    updatePath();
  });
}

try {
  startMap();
} catch (error) {
  statusMessage.textContent = 'Карта не запустилась. Проверьте подключение к интернету и поддержку WebGL в браузере.';
  console.error(error);
}
