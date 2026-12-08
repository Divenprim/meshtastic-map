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
const distance = document.querySelector('#distance');
const distanceValue = document.querySelector('#distance-value');
const points = [null, null];
const coordinateFormat = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const distanceFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const radioProfile = bindRadioProfile();
let activePoint = 0;

function describePoint({ lat, lng }) {
  return `${coordinateFormat.format(lat)}°; ${coordinateFormat.format(lng)}°`;
}

function renderPoints() {
  pointButtons.forEach((button, index) => {
    const point = points[index];
    button.setAttribute('aria-pressed', String(index === activePoint));
    pointReadouts[index].textContent = point ? describePoint(point.coordinates) : 'Выбрать на карте';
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
  });

  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.doubleClickZoom.disable();
  map.dragRotate.disable();
  map.touchZoomRotate.disableRotation();
  let routePanel;
  let accessPanel;

  function updatePath() {
    const [start, end] = points.map(point => point?.coordinates);
    const features = start && end ? [{
      type: 'Feature', properties: {}, geometry: radioModel.lineGeometry(radioModel.trace(start, end, 100)),
    }] : [];
    map.getSource('radio-path').setData({ type: 'FeatureCollection', features });
    radioProfile.setEndpoints(start, end);
    routePanel.setPoints(points);
    accessPanel.setOrigin(start);
    renderPoints();
  }

  function setPoint(location, index = activePoint, routeNodeId = null) {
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
    } else {
      const element = document.createElement('span');
      element.className = 'map-marker';
      element.dataset.point = index;
      element.textContent = pointLabels[index];
      element.setAttribute('aria-hidden', 'true');
      const marker = new maplibregl.Marker({ element, draggable: true, clickTolerance: 4 }).setLngLat(coordinates).addTo(map);
      const point = { coordinates, marker, routeNodeId };
      points[index] = point;
      element.addEventListener('click', event => event.stopPropagation());
      const updateDraggedPoint = () => {
        const next = marker.getLngLat().wrap();
        if (next.lng === point.coordinates.lng && next.lat === point.coordinates.lat) return;
        point.coordinates = next;
        point.routeNodeId = null;
        updatePath();
      };
      marker.on('drag', updateDraggedPoint);
      marker.on('dragend', updateDraggedPoint);
      if (!points[1 - index]) activePoint = 1 - index;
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
    accessPanel = bindAccessPanel(map, position => setPoint(position, 1));
    const nodes = bindNodeLayer(map, setPoint, accessPanel.setNodes);
    map.addSource('radio-path', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'radio-path', type: 'line', source: 'radio-path', paint: {
      'line-color': '#f5ca87', 'line-width': 3, 'line-dasharray': [2, 1.4],
    } });
    routePanel = bindRoutePanel(map, setPoint);
    const radioLogs = bindRadioLogs(map, setPoint, (positions, reports, synthetic) => routePanel.setData(positions, reports, points, synthetic));
    ready = true;
    showRussia(0);
    statusMessage.hidden = true;
    for (const button of [...pointButtons, centerButton, russiaButton, worldButton, buildingsButton]) button.disabled = false;
    map.on('click', event => {
      if (radioLogs.handleClick(event)) {
        nodes?.closePopup();
        return;
      }
      if (!nodes?.handleClick(event)) setPoint(event.lngLat);
    });
    centerButton.addEventListener('click', () => setPoint(map.getCenter()));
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
      renderPoints();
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
