const coverageDirections = 8;
const coverageBuildingLimit = 10000;
const coverageColors = { unknown: '#a8abb9', fresnel: '#ffcc66', clear: '#51d6a0' };

function coveragePoint(origin, direction, meters) {
  const angle = direction * 2 * Math.PI / coverageDirections;
  return radioModel.offset(origin, meters * Math.sin(angle), meters * Math.cos(angle));
}

function coverageBearing(origin, point) {
  const radians = Math.PI / 180;
  const from = origin.lat * radians;
  const to = point.lat * radians;
  const delta = (point.lng - origin.lng) * radians;
  const angle = Math.atan2(Math.sin(delta) * Math.cos(to),
    Math.cos(from) * Math.sin(to) - Math.sin(from) * Math.cos(to) * Math.cos(delta));
  return (angle * coverageDirections / (2 * Math.PI) + coverageDirections) % coverageDirections;
}

function coverageSources(origin, metadata, neighbors, meters, settings, fallbackHeight, onlyOrigin = false) {
  const sources = metadata || onlyOrigin ? [{ point: origin, metadata, name: metadata?.name || 'Точка A', settings }] : [];
  const nearby = neighbors.filter(node => node.id !== metadata?.id)
    .map(node => ({ node, point: { lng: node.longitude, lat: node.latitude } }))
    .map(entry => ({ ...entry, meters: radioModel.distance(origin, entry.point) }))
    .filter(entry => entry.meters <= meters)
    .sort((a, b) => a.meters - b.meters);
  for (const { node, point } of nearby) {
    const region = node.defaultChannel && radioRegions.get(node.radioRegion);
    const frequency = region ? (region[1] + region[2]) / 2 : settings.frequency;
    sources.push({ point, metadata: node, name: node.name || node.shortName || `Узел ${node.id}`,
      settings: { ...settings, frequency, roofA: false, heightA: fallbackHeight } });
  }
  return sources;
}

async function sampleCoverageRay(source, direction, radius, divisions, signal) {
  const distances = [35, ...Array.from({ length: divisions }, (_, index) => radius * (index + 1) / divisions)];
  const values = Array(distances.length).fill(null);

  async function measure(length, includeBuildings, acceptsDistance) {
    const settings = { ...source.settings, includeBuildings };
    const slots = distances.flatMap((distance, index) => acceptsDistance(distance)
      ? [{ index, distance, fraction: distance / length }] : []);
    if (!slots.length) return;
    try {
      const end = coveragePoint(source.point, direction, length);
      const samples = await sampleRadioPath(source.point, end, length, settings, signal, slots.map(slot => slot.fraction));
      signal.throwIfAborted();
      for (const { index, distance, fraction } of slots) {
        const count = samples.fractions.indexOf(fraction) + 1;
        const profile = { ...samples, fractions: samples.fractions.slice(0, count).map(value => value / fraction),
          elevations: samples.elevations.slice(0, count), buildings: samples.buildings.slice(0, count) };
        const analysis = analyzeRadioPath(profile, distance, settings, [source.metadata, null]);
        const margin = settings.linkBudget - analysis.pathLoss;
        if (settings.roofA && samples.building.roofs[0] == null) continue;
        if (source.settings.includeBuildings && samples.building.state !== 'complete'
          && analysis.opticalClearance > 0 && margin >= 0) continue;
        values[index] = [analysis.opticalClearance, analysis.clearance, margin];
      }
    } catch {
      signal.throwIfAborted();
    }
  }

  if (source.settings.includeBuildings && radius > coverageBuildingLimit) {
    await measure(coverageBuildingLimit, true, distance => distance <= coverageBuildingLimit);
    await measure(radius, false, distance => distance > coverageBuildingLimit);
  } else {
    await measure(radius, source.settings.includeBuildings, () => true);
  }
  return values;
}

function clipCoverageTriangle(polygon, metric, threshold) {
  const output = [];
  for (let index = 0; index < polygon.length; index++) {
    const a = polygon[index];
    const b = polygon[(index + 1) % polygon.length];
    const first = a[metric] >= threshold;
    const second = b[metric] >= threshold;
    if (first) output.push(a);
    if (first !== second) {
      const fraction = (threshold - a[metric]) / (b[metric] - a[metric]);
      output.push(a.map((value, dimension) => value + fraction * (b[dimension] - value)));
    }
  }
  return output;
}

function coveragePolygons(rays, divisions, draw) {
  for (let direction = 0; direction < coverageDirections; direction++) {
    const next = (direction + 1) % coverageDirections;
    for (let index = 0; index < divisions; index++) {
      const a = [direction, index, rays[direction][index]];
      const b = [direction + 1, index, rays[next][index]];
      const c = [direction + 1, index + 1, rays[next][index + 1]];
      const d = [direction, index + 1, rays[direction][index + 1]];
      for (const triangle of [[a, b, c], [a, c, d]]) {
        if (triangle.some(vertex => vertex[2] == null)) {
          draw('unknown', triangle);
          continue;
        }
        const values = triangle.map(([angle, range, sample]) => [angle, range, ...sample]);
        const possible = clipCoverageTriangle(clipCoverageTriangle(values, 2, 0.0001), 4, 0);
        if (possible.length >= 3) draw('fresnel', possible);
        const clear = clipCoverageTriangle(possible, 3, 0.0001);
        if (clear.length >= 3) draw('clear', clear);
      }
    }
  }
}

function coverageRank(source, position, radius, divisions) {
  if (!source.rays) return 0;
  const distance = radioModel.distance(source.point, position);
  if (distance > radius) return 0;
  const angle = coverageBearing(source.point, position);
  const first = Math.floor(angle);
  const second = (first + 1) % coverageDirections;
  const range = distance * divisions / radius;
  const step = Math.min(divisions - 1, Math.floor(range));
  const x = angle - first;
  const y = range - step;
  const [a, d] = [source.rays[first][step], source.rays[first][step + 1]];
  const [b, c] = [source.rays[second][step], source.rays[second][step + 1]];
  const vertices = y <= x ? [a, b, c] : [a, c, d];
  if (vertices.some(value => value == null)) return 1;
  const weights = y <= x ? [1 - x, x - y, y] : [1 - y, x, y - x];
  const [optical, fresnel, margin] = [0, 1, 2].map(metric =>
    vertices.reduce((sum, vertex, index) => sum + vertex[metric] * weights[index], 0));
  if (optical < 0.0001 || margin < 0) return 0;
  return fresnel >= 0.0001 ? 3 : 2;
}

function bindCoveragePanel(map, openProfile, framePath, profiles) {
  const layerId = 'coverage-field';
  const nodesLayer = 'coverage-transmitters';
  const status = document.querySelector('#coverage-status');
  const note = document.querySelector('#coverage-note');
  const legend = document.querySelector('#coverage-key');
  const frameButton = document.querySelector('#coverage-frame');
  const form = document.querySelector('#radio-form');
  const radius = document.querySelector('#coverage-radius');
  const density = document.querySelector('#coverage-density');
  const receiverHeight = document.querySelector('#coverage-height');
  const fallbackHeight = document.querySelector('#coverage-node-height');
  const view = document.querySelector('#coverage-view');
  const hopControl = document.querySelector('#coverage-hop-control');
  const hopLimit = document.querySelector('#coverage-hop-limit');
  const continueButton = document.querySelector('#coverage-continue');
  const routePanel = document.querySelector('#coverage-route');
  const routeStatus = document.querySelector('#coverage-route-status');
  const routeDetail = document.querySelector('#coverage-route-detail');
  const routeProfile = document.querySelector('#coverage-route-profile');
  const routeLayer = 'coverage-chain';
  const empty = { type: 'FeatureCollection', features: [] };
  const makeCanvas = () => Object.assign(document.createElement('canvas'), { width: 900, height: 900 });
  const canvas = makeCanvas();
  const masks = Object.entries(coverageColors).map(([kind, color]) => [kind, { canvas: makeCanvas(), color }]);
  const context = canvas.getContext('2d');
  const before = map.getStyle().layers.find(layer => layer.type === 'symbol')?.id;
  let origin;
  let metadata;
  let positions = [];
  let active = false;
  let job;
  let controller;
  let probeController;
  let startTimer;
  let paintFrame;

  map.addSource(layerId, { type: 'canvas', canvas, coordinates: [[-1, 1], [1, 1], [1, -1], [-1, -1]], animate: false });
  map.addLayer({ id: layerId, type: 'raster', source: layerId, layout: { visibility: 'none' },
    paint: { 'raster-opacity': 0.57, 'raster-fade-duration': 0 } }, before);
  map.addSource(nodesLayer, { type: 'geojson', data: empty });
  map.addLayer({ id: nodesLayer, type: 'circle', source: nodesLayer, layout: { visibility: 'none' },
    paint: { 'circle-radius': 3.8, 'circle-color': ['case', ['==', ['get', 'reachable'], false], '#7a8998', '#e0fbf9'],
      'circle-stroke-width': 1.4, 'circle-stroke-color': '#214245' } });
  map.addSource(routeLayer, { type: 'geojson', data: empty });
  map.addLayer({ id: routeLayer, type: 'line', source: routeLayer, layout: { visibility: 'none', 'line-cap': 'round' },
    paint: { 'line-color': '#c9fff6', 'line-width': 4, 'line-opacity': .95 } });

  function bounds(points, sourceRadius) {
    const corners = points.flatMap(point => Array.from({ length: 16 }, (_, index) => coveragePoint(point, index / 2, sourceRadius)));
    const longitudes = corners.map(point => point.lng + 360 * Math.round((origin.lng - point.lng) / 360));
    const latitudes = corners.map(point => Math.min(85.051128, Math.max(-85.051128, point.lat)));
    const west = Math.min(...longitudes);
    const east = Math.max(...longitudes);
    const north = Math.max(...latitudes);
    const south = Math.min(...latitudes);
    return [[west, north], [east, north], [east, south], [west, south]];
  }

  function drawSource(current, source) {
    for (const [, mask] of masks) {
      mask.context = mask.canvas.getContext('2d');
      mask.context.fillStyle = mask.color;
    }
    coveragePolygons(source.rays, current.divisions, (kind, polygon) => {
      if (current.reach && kind !== 'clear') return;
      const target = masks.find(([key]) => key === kind)[1].context;
      target.beginPath();
      for (let index = 0; index < polygon.length; index++) {
        const [angle, range] = polygon[index];
        const [endAngle, endRange] = polygon[(index + 1) % polygon.length];
        const segments = Math.max(1, Math.ceil(Math.abs(endAngle - angle) * 5));
        for (let step = 0; step < segments; step++) {
          const fraction = step / segments;
          const point = coveragePoint(source.point, angle + (endAngle - angle) * fraction,
            (range + (endRange - range) * fraction) * current.radius / current.divisions);
          const [x, y] = current.project(point);
          if (index === 0 && step === 0) target.moveTo(x, y);
          else target.lineTo(x, y);
        }
      }
      target.closePath();
      target.fill();
    });
  }

  function paint() {
    paintFrame = null;
    if (!active || !job) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    for (const [, mask] of masks) context.drawImage(mask.canvas, 0, 0);
    const raster = map.getSource(layerId);
    raster.play();
    map.once('render', () => raster.pause());
    const total = job.sources.length;
    const { reach } = job;
    const working = reach && !reach.paused && (controller || reach.cursor < reach.queue.length);
    const message = reach ? `${working ? 'Проверяем связи. ' : ''}Достижимо узлов · ${reach.reached.size - 1} из ${total - 1}. Звеньев рассмотрено · ${reach.checks}.${reach.paused ? ' Поиск приостановлен.' : ''}${reach.missing ? ` Нет полных данных по ${reach.missing} зв.` : ''}`
      : job.completed === total ? `Рассчитано передатчиков · ${total}` : `Расчёт передатчиков · ${job.completed} / ${total}`;
    if (!job.failed && status.textContent !== message) status.textContent = message;
    continueButton.hidden = !reach?.paused || Boolean(controller);
    for (const item of legend.children) item.hidden = Boolean(reach) && item.dataset.coverageKind !== 'clear';
    legend.hidden = false;
  }

  function drawTransmitters(current) {
    map.getSource(nodesLayer).setData({ type: 'FeatureCollection', features: current.sources.filter(source => source.point !== origin).map(source => ({
      type: 'Feature', properties: { reachable: current.reach?.reached.has(source) ?? true },
      geometry: { type: 'Point', coordinates: [source.point.lng, source.point.lat] },
    })) });
  }

  function frame() {
    if (!origin) return;
    const area = job?.corners ?? bounds([origin], Number(radius.value) * 1000);
    framePath(area.map(([lng, lat]) => ({ lng, lat })));
  }

  function cancel() {
    clearTimeout(startTimer);
    controller?.abort();
    controller = null;
    if (probeController) {
      probeController.abort();
      probeController = null;
      clearRoute();
    }
    cancelAnimationFrame(paintFrame);
    paintFrame = null;
  }

  function clearRoute() {
    routePanel.hidden = true;
    routeProfile.hidden = true;
    routeProfile.onclick = null;
    map.getSource(routeLayer).setData(empty);
  }

  async function traceToPoint(current, point) {
    probeController?.abort();
    const request = new AbortController();
    probeController = request;
    const { signal } = request;
    clearRoute();
    routePanel.hidden = false;
    routeStatus.textContent = 'Проверяем последнее звено…';
    routeDetail.textContent = '';
    const candidates = [...current.reach.reached].map(([source, state]) => ({
      source, state, meters: radioModel.distance(source.point, point), rank: coverageRank(source, point, current.radius, current.divisions),
    })).filter(({ meters }) => meters >= 10 && meters <= current.radius)
      .sort((a, b) => b.rank - a.rank || a.state.hops - b.state.hops || a.meters - b.meters);
    try {
      let missing = false;
      for (const { source, state, meters } of candidates.slice(0, 6)) {
        const receiver = { point, settings: { ...source.settings, heightA: source.settings.heightB, roofA: false } };
        const result = await assessCoverageLink(profiles, source, receiver, meters, signal);
        signal.throwIfAborted();
        missing ||= Boolean(result.missing || result.buildingsIncomplete);
        if (!result.allowed || !freeClearanceTrip(result)) continue;
        const chain = coverageChain(state);
        const points = [...chain.map(item => item.point), point];
        const features = points.slice(1).map((destination, index) => ({
          type: 'Feature', properties: {}, geometry: radioModel.lineGeometry(radioModel.trace(points[index], destination, 24)),
        }));
        map.getSource(routeLayer).setData({ type: 'FeatureCollection', features });
        routeStatus.textContent = `${chain.map(item => item === current.sources[0] ? 'A' : item.name).join(' → ')} → Точка на карте`;
        const unknown = chain.some(item => !item.metadata?.defaultChannel || !radioRegions.has(item.metadata.radioRegion) || !radioPresets[item.metadata.modemPreset]);
        routeDetail.textContent = `Расчётная цепочка · звеньев ${points.length - 1} · ретрансляторов ${chain.length - 1}.${unknown ? ' Часть настроек радио неизвестна.' : ''}`;
        routeProfile.onclick = () => openProfile(source.point, point, source.metadata, source.settings, source.name, 'Последнее звено цепочки из A');
        routeProfile.hidden = false;
        return;
      }
      routeStatus.textContent = missing ? 'Для пути до точки не хватает данных' : 'Свободный просвет до точки не найден';
      routeDetail.textContent = candidates.length > 6 ? 'Проверены шесть возможных последних звеньев.' : 'Проверены последние звенья от доступных в этой области передатчиков.';
    } finally {
      if (probeController === request) probeController = null;
    }
  }

  function schedule() {
    cancel();
    if (!active) return;
    const reachable = view.value === 'reachable';
    const onlyOrigin = view.value === 'origin';
    hopControl.hidden = !reachable;
    frameButton.disabled = !origin;
    if (!origin || !receiverHeight.checkValidity() || (!onlyOrigin && !fallbackHeight.checkValidity()) || (reachable && !hopLimit.checkValidity())
      || Math.abs(origin.lat) >= 85.051128 || !['heightA', 'frequency', 'linkBudget'].every(name => form.elements[name].checkValidity())) {
      job = null;
      clearRoute();
      continueButton.hidden = true;
      status.textContent = !origin ? 'Поставьте точку A на карте.' : Math.abs(origin.lat) >= 85.051128
        ? 'Для этой широты нет данных рельефа.' : 'Проверьте параметры радио и высоты.';
      note.hidden = true;
      legend.hidden = true;
      map.setLayoutProperty(layerId, 'visibility', 'none');
      map.getSource(nodesLayer).setData(empty);
      return;
    }
    const { heightA, frequency, linkBudget, includeBuildings, roofA, useNodeHeights } = readRadioSettings(form);
    const region = reachable && metadata?.defaultChannel && radioRegions.get(metadata.radioRegion);
    const networkFrequency = region ? (region[1] + region[2]) / 2 : frequency;
    const settings = { heightA, frequency: networkFrequency, linkBudget, includeBuildings, roofA, useNodeHeights, heightB: receiverHeight.valueAsNumber, roofB: false };
    const meters = Number(radius.value) * 1000;
    const divisions = Number(density.value);
    const sources = coverageSources(origin, metadata, onlyOrigin ? [] : positions, meters, settings, fallbackHeight.valueAsNumber, onlyOrigin || reachable);
    sources.forEach((source, index) => {
      source.index = index;
      if (reachable) source.settings.frequency = networkFrequency;
    });
    if (!sources.length) {
      job = null;
      clearRoute();
      continueButton.hidden = true;
      status.textContent = 'Рядом с A нет загруженных узлов.';
      note.textContent = 'Для расчёта без узлов выберите «Только точка A».';
      note.hidden = false;
      legend.hidden = true;
      map.setLayoutProperty(layerId, 'visibility', 'none');
      map.getSource(nodesLayer).setData(empty);
      return;
    }
    const key = JSON.stringify([view.value, meters, divisions, reachable ? hopLimit.valueAsNumber : null, sources.map(source =>
      [source.point, source.settings, source.metadata?.id, source.metadata?.altitudeMsl, source.metadata?.role,
        source.metadata?.defaultChannel, source.metadata?.radioRegion, source.metadata?.modemPreset])]);
    if (job?.key !== key) {
      clearRoute();
      for (const [, mask] of masks) mask.canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
      const corners = bounds(sources.map(source => source.point), meters);
      const [nw, se] = [corners[0], corners[2]].map(coordinate => maplibregl.MercatorCoordinate.fromLngLat(coordinate));
      const project = point => {
        const lng = point.lng + 360 * Math.round((origin.lng - point.lng) / 360);
        const clamped = Math.min(85.051128, Math.max(-85.051128, point.lat));
        const { x, y } = maplibregl.MercatorCoordinate.fromLngLat([lng, clamped]);
        return [(x - nw.x) * canvas.width / (se.x - nw.x), (y - nw.y) * canvas.height / (se.y - nw.y)];
      };
      const reach = reachable ? makeCoverageReach(sources, hopLimit.valueAsNumber, meters, networkFrequency) : null;
      job = { key, sources, corners, project, completed: 0, radius: meters, divisions, reach };
      map.getSource(layerId).setCoordinates(corners);
      drawTransmitters(job);
    }
    map.setLayoutProperty(layerId, 'visibility', 'visible');
    note.hidden = false;
    note.textContent = reachable ? `Расчёт по свободному просвету, ${networkFrequency.toLocaleString('ru-RU')} МГц. Серые точки — узлы без найденной цепочки. Нажмите на зону для расчёта пути до точки.`
      : `Восемь направлений от каждого передатчика. Границы между ними приближённые. ${includeBuildings ? 'Здания проверяются на звеньях до 10 км.' : 'Проверка зданий вдоль луча выключена.'} Нажмите на карту в зоне расчёта, чтобы открыть профиль.`;
    paint();
    if (job.reach ? !job.reach.paused && (job.reach.cursor < job.reach.queue.length || job.completed < job.reach.reached.size)
      : job.completed < job.sources.length) startTimer = setTimeout(() => calculate(job), 250);
  }

  async function calculate(current) {
    const request = new AbortController();
    controller = request;
    current.failed = false;
    const { signal } = request;
    async function drawPending(queue) {
      for (const source of queue.filter(item => !item.rays)) {
        const rays = [];
        for (let direction = 0; direction < coverageDirections; direction += 2) {
          const pair = await Promise.all([direction, direction + 1].map(index =>
            sampleCoverageRay(source, index, current.radius, current.divisions, signal)));
          rays.push(...pair);
        }
        signal.throwIfAborted();
        source.rays = rays;
        drawSource(current, source);
        current.completed++;
        if (paintFrame == null) paintFrame = requestAnimationFrame(paint);
      }
    }
    const update = () => { if (paintFrame == null) paintFrame = requestAnimationFrame(paint); };
    continueButton.hidden = true;
    try {
      const reach = current.reach;
      if (reach) {
        await drawPending(current.sources.slice(0, 1));
        await extendCoverageReach(reach, (from, to, meters, signal) =>
          assessCoverageLink(profiles, from, to, meters, signal), signal, update);
        drawTransmitters(current);
        await drawPending([...reach.reached.keys()]);
      } else {
        await drawPending(current.sources);
      }
    } catch (error) {
      if (!signal.aborted) {
        current.failed = true;
        status.textContent = 'Не удалось построить зону покрытия.';
        console.error(error);
      }
    } finally {
      if (controller === request) {
        controller = null;
        if (!signal.aborted) update();
      }
    }
  }

  frameButton.addEventListener('click', frame);
  document.querySelector('#coverage-controls').addEventListener('input', schedule);
  radius.addEventListener('change', () => { if (active) frame(); });
  view.addEventListener('change', () => { if (active) frame(); });
  continueButton.addEventListener('click', () => {
    if (job?.reach?.paused && !controller) calculate(job);
  });
  form.addEventListener('input', schedule);
  return {
    setActive(show) {
      if (active === show) return;
      active = show;
      map.setLayoutProperty(layerId, 'visibility', show ? 'visible' : 'none');
      map.setLayoutProperty(nodesLayer, 'visibility', show ? 'visible' : 'none');
      map.setLayoutProperty(routeLayer, 'visibility', show ? 'visible' : 'none');
      if (!show) legend.hidden = true;
      schedule();
    },
    setNodes(nodes) {
      positions = nodes;
      if (active && view.value !== 'origin') schedule();
    },
    setOrigin(point, data) {
      if (point?.lng === origin?.lng && point?.lat === origin?.lat && data === metadata) return;
      origin = point;
      metadata = data;
      schedule();
    },
    frame,
    handleClick(event) {
      if (!job) return false;
      const point = event.lngLat.wrap();
      if (job.reach) {
        if (!job.sources.some(source => radioModel.distance(source.point, point) <= job.radius)) return false;
        traceToPoint(job, point).catch(error => {
          if (error.name !== 'AbortError') {
            routeStatus.textContent = 'Не удалось рассчитать цепочку до точки';
            console.error(error);
          }
        });
        return true;
      }
      let candidate;
      let best = -1;
      let distance = Infinity;
      let inside = false;
      for (const source of job.sources) {
        const meters = radioModel.distance(source.point, point);
        if (meters > job.radius) continue;
        inside = true;
        if (!source.rays || meters < 10) continue;
        const rank = coverageRank(source, point, job.radius, job.divisions);
        if (rank > best || (rank === best && meters < distance)) {
          candidate = source;
          best = rank;
          distance = meters;
        }
      }
      if (!candidate) return inside;
      openProfile(candidate.point, point, candidate.metadata, candidate.settings, candidate.name, 'Профиль до выбранной точки');
      return true;
    },
  };
}
