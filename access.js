function shortlistAccessNodes(positions, origin, radius, maxAgeDays, now = Date.now()) {
  const cutoff = now - maxAgeDays * 86400000;
  const eligible = [];
  for (const node of positions) {
    const observed = Date.parse(node.positionTime);
    if (!(observed >= cutoff && observed <= now)) continue;
    const coordinates = { lng: node.longitude, lat: node.latitude };
    const length = radioModel.distance(origin, coordinates);
    if (length >= 10 && length <= radius) eligible.push({ node, coordinates, length });
  }
  eligible.sort((a, b) => a.length - b.length);
  return { candidates: eligible.slice(0, 6), total: eligible.length };
}

function bindAccessPanel(map, setDestination, recordProfile) {
  const panel = document.querySelector('#access-panel');
  const toggle = document.querySelector('#show-access');
  const controls = document.querySelector('#access-controls');
  const radius = document.querySelector('#access-radius');
  const age = document.querySelector('#access-age');
  const status = document.querySelector('#access-status');
  const list = document.querySelector('#access-results');
  const form = document.querySelector('#radio-form');
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  const layerId = 'onemesh-access-estimates';
  const labels = {
    clear: 'Свободный просвет и достаточный бюджет',
    fresnel: 'Рельеф входит в зону Френеля', blocked: 'Рельеф перекрывает луч',
    'building-fresnel': 'Здание входит в зону Френеля', 'building-blocked': 'Здание перекрывает луч',
    budget: 'Недостаточный бюджет линии', unavailable: 'Данных высот недостаточно',
  };
  const rank = { clear: 0, fresnel: 1, 'building-fresnel': 1, blocked: 2, 'building-blocked': 2, budget: 3, unavailable: 4 };
  let positions = [];
  let origin;
  let originData;
  let request;
  let pending;

  map.addSource(layerId, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: layerId, type: 'line', source: layerId, paint: {
    'line-color': ['match', ['get', 'verdict'], 'clear', '#79e4bd', ['fresnel', 'building-fresnel'], '#f5ca87', 'limited', '#a7b9bf', '#ff977e'],
    'line-width': 2.5, 'line-opacity': 0.8, 'line-dasharray': [3, 2],
  } });

  function schedule() {
    clearTimeout(pending);
    request?.abort();
    request = null;
    controls.hidden = !toggle.checked;
    list.hidden = true;
    list.replaceChildren();
    map.getSource(layerId).setData({ type: 'FeatureCollection', features: [] });
    if (!toggle.checked) return;
    if (!origin) {
      status.textContent = 'Поставьте точку A на карте.';
      return;
    }
    if (!form.checkValidity()) {
      status.textContent = 'Проверьте параметры радио.';
      return;
    }
    status.textContent = 'Подбираем ближайшие узлы…';
    pending = setTimeout(calculate, 350);
  }

  async function calculate() {
    const start = origin;
    const startData = originData;
    const { candidates, total } = shortlistAccessNodes(positions, start, Number(radius.value) * 1000, Number(age.value));
    if (!candidates.length) {
      status.textContent = 'В радиусе поиска нет позиций нужной давности на расстоянии от 10 м.';
      return;
    }

    const controller = new AbortController();
    request = controller;
    const settings = readRadioSettings(form);
    let index = 0;
    const estimates = [];
    status.textContent = `Загружаем рельеф для ${candidates.length} ближайших из ${total} позиций…`;

    async function worker() {
      while (!controller.signal.aborted && index < candidates.length) {
        const candidate = candidates[index++];
        const local = new AbortController();
        const signal = AbortSignal.any([controller.signal, local.signal]);
        try {
          const samples = await sampleRadioPath(start, candidate.coordinates, candidate.length, settings, signal);
          signal.throwIfAborted();
          const positions = [startData, candidate.node];
          const analysis = analyzeRadioPath(samples, candidate.length, settings, positions);
          recordProfile(start, candidate.coordinates, positions, settings, analysis, samples.building.state);
          estimates.push({ ...candidate, verdict: radioModel.classifyLink(analysis, settings.linkBudget),
            margin: settings.linkBudget - analysis.pathLoss, clearance: analysis.clearance,
            limited: ['partial', 'limited', 'unavailable'].includes(samples.building.state), buildingNote: describeBuildingData(samples.building, settings, format) });
        } catch {
          if (!controller.signal.aborted) estimates.push({ ...candidate, verdict: 'unavailable' });
        } finally {
          local.abort();
        }
      }
    }

    await Promise.all([worker(), worker()]);
    if (controller.signal.aborted) return;
    request = null;
    showEstimates(start, estimates, total);
  }

  function showEstimates(start, estimates, total) {
    estimates.sort((a, b) => rank[a.verdict] - rank[b.verdict] || a.length - b.length);
    const features = estimates.filter(({ verdict }) => verdict !== 'unavailable').map(({ coordinates, verdict, limited }) => ({
      type: 'Feature', properties: { verdict: limited && verdict === 'clear' ? 'limited' : verdict },
      geometry: radioModel.lineGeometry(radioModel.trace(start, coordinates, 20)),
    }));
    map.getSource(layerId).setData({ type: 'FeatureCollection', features });
    const clear = estimates.filter(estimate => estimate.verdict === 'clear' && !estimate.limited).length;
    status.textContent = `Ближайшие позиции · ${estimates.length} из ${total}. Свободный просвет и достаточный бюджет · ${clear}.`;
    list.replaceChildren(...estimates.map(({ node, coordinates, length, verdict, margin, clearance, buildingNote, limited }) => {
      const row = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = `${node.name || `Узел ${node.id}`} · ${format.format(length / 1000)} км`;
      const conclusion = document.createElement('p');
      conclusion.dataset.tone = limited && verdict === 'clear' ? 'limited' : verdict;
      conclusion.textContent = limited && verdict === 'clear' ? 'Просвет свободен в пределах проверенных данных' : labels[verdict];
      const metrics = document.createElement('p');
      const observed = `Позиция · ${dateFormat.format(new Date(node.positionTime))}`;
      metrics.textContent = verdict === 'unavailable' ? observed
        : `Запас в свободном пространстве · ${format.format(margin)} дБ. Просвет Френеля · ${format.format(clearance)} м. ${observed}.`;
      const buildingDetails = document.createElement('p');
      buildingDetails.textContent = buildingNote ?? '';
      buildingDetails.hidden = !buildingNote;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'text-button';
      button.textContent = 'Открыть профиль A–B';
      button.addEventListener('click', () => {
        setDestination(new maplibregl.LngLat(coordinates.lng, coordinates.lat), node);
        document.querySelector('#radio-panel').scrollIntoView({ block: 'nearest' });
      });
      row.append(title, conclusion, metrics, buildingDetails, button);
      return row;
    }));
    list.hidden = false;
  }

  for (const control of [toggle, radius, age]) control.addEventListener('change', schedule);
  form.addEventListener('input', schedule);

  return {
    setNodes(nodes) {
      positions = nodes;
      panel.hidden = !nodes.length;
      schedule();
    },
    setOrigin(point, metadata) {
      if (point?.lng === origin?.lng && point?.lat === origin?.lat && originData === metadata) return;
      origin = point;
      originData = metadata;
      schedule();
    },
  };
}
