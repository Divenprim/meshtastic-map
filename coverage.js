function clipCoverageRing(ring, longitude, keepEast) {
  const clipped = [];
  const inside = point => keepEast ? point[0] >= longitude : point[0] <= longitude;
  for (let index = 0; index < ring.length; index++) {
    const from = ring[index];
    const to = ring[(index + 1) % ring.length];
    if (inside(from)) clipped.push(from);
    if (inside(from) !== inside(to)) {
      const fraction = (longitude - from[0]) / (to[0] - from[0]);
      clipped.push([longitude, from[1] + fraction * (to[1] - from[1])]);
    }
  }
  return clipped;
}

function coverageGeometry(ring) {
  const firstWorld = Math.floor((Math.min(...ring.map(point => point[0])) + 180) / 360);
  const lastWorld = Math.floor((Math.max(...ring.map(point => point[0])) + 180) / 360);
  const polygons = [];
  for (let world = firstWorld; world <= lastWorld; world++) {
    const west = world * 360 - 180;
    const east = west + 360;
    const points = clipCoverageRing(clipCoverageRing(ring, west, true), east, false);
    if (points.length < 3) continue;
    const closed = points.map(([lng, lat]) => [lng - world * 360, lat]);
    closed.push(closed[0]);
    polygons.push([closed]);
  }
  return polygons.length === 1 ? { type: 'Polygon', coordinates: polygons[0] }
    : { type: 'MultiPolygon', coordinates: polygons };
}

function gridCoverage(origin, radius, divisions) {
  const size = radius / divisions;
  const cells = [];
  const corners = Array.from({ length: 6 }, (_, index) => {
    const angle = (index + 0.5) * Math.PI / 3;
    return [size * Math.cos(angle), size * Math.sin(angle)];
  });
  for (let row = -divisions; row <= divisions; row++) {
    for (let column = -2 * divisions; column <= 2 * divisions; column++) {
      const east = Math.sqrt(3) * size * (column + row / 2);
      const north = 1.5 * size * row;
      const distance = Math.hypot(east, north);
      if (distance > radius) continue;
      const point = radioModel.offset(origin, distance === 0 ? 35 : east, north);
      const ring = corners.map(([x, y]) => {
        const { lng, lat } = radioModel.offset(origin, east + x, north + y);
        return [lng + 360 * Math.round((origin.lng - lng) / 360), lat];
      });
      cells.push({ id: `${column}:${row}`, distance, point, geometry: coverageGeometry(ring), kind: 'pending' });
    }
  }
  return cells.sort((a, b) => a.distance - b.distance);
}

function bindCoveragePanel(map, openProfile, framePath) {
  const layerId = 'coverage-cells';
  const status = document.querySelector('#coverage-status');
  const note = document.querySelector('#coverage-note');
  const legend = document.querySelector('#coverage-key');
  const frameButton = document.querySelector('#coverage-frame');
  const form = document.querySelector('#radio-form');
  const radius = document.querySelector('#coverage-radius');
  const density = document.querySelector('#coverage-density');
  const receiverHeight = document.querySelector('#coverage-height');
  const legendItems = [...legend.querySelectorAll('li')];
  const empty = { type: 'FeatureCollection', features: [] };
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  let origin;
  let metadata;
  let active = false;
  let job;
  let controller;
  let startTimer;
  let paintFrame;

  map.addSource(layerId, { type: 'geojson', data: empty });
  map.addLayer({ id: layerId, type: 'fill', source: layerId, layout: { visibility: 'none' }, paint: {
    'fill-color': ['match', ['get', 'kind'], 'clear', '#51d6a0', 'fresnel', '#ffcc66',
      'blocked', '#fb796d', 'unknown', '#a8abb9', '#657b89'],
    'fill-outline-color': '#182b34',
    'fill-opacity': ['match', ['get', 'kind'], 'pending', 0.16, 'unknown', 0.4, 0.62],
  } }, map.getStyle().layers.find(layer => layer.type === 'symbol')?.id);

  function draw() {
    paintFrame = null;
    if (!active || !job) return;
    const counts = { clear: 0, fresnel: 0, blocked: 0, unknown: 0, pending: 0 };
    const features = job.cells.map(cell => {
      counts[cell.kind]++;
      return { type: 'Feature', id: cell.id, properties: { id: cell.id, kind: cell.kind }, geometry: cell.geometry };
    });
    map.getSource(layerId).setData({ type: 'FeatureCollection', features });
    for (const item of legendItems) item.querySelector('b').textContent = counts[item.dataset.coverageKind];
    const total = features.length;
    const message = counts.pending ? `Расчёт ячеек · ${total - counts.pending} / ${total}` : `Проверено ячеек · ${total}`;
    if (status.textContent !== message) status.textContent = message;
    legend.hidden = false;
    note.hidden = false;
    note.textContent = `Проверена одна точка в ячейке. ${job.settings.includeBuildings ? 'Здания учитываются на звеньях до 10 км при наличии тайлов.' : 'Застройка вдоль луча выключена в параметрах радио.'} Нажмите ячейку, чтобы открыть профиль.`;
  }

  function frame() {
    if (!origin) return;
    const meters = Number(radius.value) * 1000 * (1 + 1 / Number(density.value));
    const points = Array.from({ length: 8 }, (_, index) => {
      const angle = index * Math.PI / 4;
      return radioModel.offset(origin, meters * Math.cos(angle), meters * Math.sin(angle));
    });
    framePath(points);
  }

  frameButton.addEventListener('click', frame);

  function cancel() {
    clearTimeout(startTimer);
    controller?.abort();
    controller = null;
    cancelAnimationFrame(paintFrame);
    paintFrame = null;
  }

  function schedule() {
    cancel();
    if (!active) return;
    frameButton.disabled = !origin;
    if (!origin || !receiverHeight.checkValidity() || Math.abs(origin.lat) >= 85.05112878
      || !['heightA', 'frequency', 'linkBudget'].every(name => form.elements[name].checkValidity())) {
      job = null;
      status.textContent = !origin ? 'Поставьте точку A на карте.' : Math.abs(origin.lat) >= 85.05112878
        ? 'Для этой широты нет данных рельефа.' : 'Проверьте параметры радио и высоту приёмника.';
      note.hidden = true;
      legend.hidden = true;
      map.getSource(layerId).setData(empty);
      return;
    }
    const { heightA, frequency, linkBudget, includeBuildings, roofA, useNodeHeights } = readRadioSettings(form);
    const settings = { heightA, frequency, linkBudget, includeBuildings, roofA, useNodeHeights, heightB: receiverHeight.valueAsNumber, roofB: false };
    const meters = Number(radius.value) * 1000;
    const divisions = Number(density.value);
    const key = JSON.stringify([origin.lng, origin.lat, metadata?.altitudeMsl, settings, meters, divisions]);
    if (job?.key !== key) {
      const cells = gridCoverage(origin, meters, divisions);
      job = { key, origin, metadata, settings, cells, byId: new Map(cells.map(cell => [cell.id, cell])) };
    }
    draw();
    if (job.cells.some(cell => cell.kind === 'pending')) startTimer = setTimeout(() => calculate(job), 250);
  }

  async function calculate(current) {
    const request = new AbortController();
    controller = request;
    const { signal } = request;
    const pending = current.cells.filter(cell => cell.kind === 'pending');
    let next = 0;
    async function worker() {
      while (next < pending.length && !signal.aborted) {
        const cell = pending[next++];
        const length = radioModel.distance(current.origin, cell.point);
        try {
          const samples = await sampleRadioPath(current.origin, cell.point, length, current.settings, signal);
          signal.throwIfAborted();
          const analysis = analyzeRadioPath(samples, length, current.settings, [current.metadata, null]);
          const verdict = radioModel.classifyLink(analysis, current.settings.linkBudget);
          if (verdict.endsWith('blocked') || verdict === 'budget') {
            cell.kind = 'blocked';
            cell.label = verdict === 'budget' ? 'Недостаточный бюджет' : verdict === 'building-blocked' ? 'Здание перекрывает луч' : 'Рельеф перекрывает луч';
          } else if ((current.settings.includeBuildings && samples.building.state !== 'complete')
            || (current.settings.roofA && samples.building.roofs[0] == null)) {
            cell.kind = 'unknown';
            cell.label = 'Не хватает сведений о зданиях или высоте крыши';
          } else if (analysis.clearance <= 0) {
            cell.kind = 'fresnel';
            cell.label = 'Ограниченный просвет Френеля';
          } else {
            cell.kind = 'clear';
            cell.label = 'Свободный расчётный просвет';
          }
          cell.detail = `${cell.label} · просвет ${format.format(analysis.clearance)} м · запас ${format.format(current.settings.linkBudget - analysis.pathLoss)} дБ`;
        } catch {
          if (signal.aborted) return;
          cell.kind = 'unknown';
          cell.detail = 'Не удалось получить профиль высот';
        }
        if (paintFrame == null) paintFrame = requestAnimationFrame(draw);
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    if (controller === request) controller = null;
  }

  document.querySelector('#coverage-controls').addEventListener('input', schedule);
  radius.addEventListener('change', () => { if (active) frame(); });
  density.addEventListener('change', () => { if (active) frame(); });
  form.addEventListener('input', schedule);
  return {
    setActive(show) {
      if (active === show) return;
      active = show;
      map.setLayoutProperty(layerId, 'visibility', show ? 'visible' : 'none');
      if (!show) legend.hidden = true;
      schedule();
    },
    setOrigin(point, data) {
      if (point?.lng === origin?.lng && point?.lat === origin?.lat && data === metadata) return;
      origin = point;
      metadata = data;
      schedule();
    },
    frame,
    handleClick(event) {
      const [feature] = map.queryRenderedFeatures(event.point, { layers: [layerId] });
      const cell = job?.byId.get(feature?.properties.id);
      if (!cell) return false;
      if (cell.kind !== 'pending') openProfile(job.origin, cell.point, job.metadata, job.settings, cell.detail);
      return true;
    },
  };
}
