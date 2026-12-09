function readRadioSettings(form) {
  return {
    ...Object.fromEntries(['heightA', 'heightB', 'frequency', 'linkBudget'].map(name => [name, form.elements[name].valueAsNumber])),
    ...Object.fromEntries(['includeBuildings', 'roofA', 'roofB', 'useNodeHeights'].map(name => [name, form.elements[name].checked])),
  };
}

async function sampleRadioPath(start, end, length, settings, signal, extraFractions = []) {
  const building = settings.includeBuildings || settings.roofA || settings.roofB
    ? await buildingData.inspect(start, end, length, settings, signal) : { state: 'off', roofs: [null, null], intervals: [] };
  const base = radioModel.profileFractions(length);
  const fractions = new Set([...base, ...extraFractions]);
  const edgeStep = 0.1 / length;
  for (const { from, to } of building.intervals) {
    fractions.add(Math.max(0, from - edgeStep));
    fractions.add(from);
    fractions.add((from + to) / 2);
    fractions.add(to);
    fractions.add(Math.min(1, to + edgeStep));
  }
  const ordered = [...fractions].sort((a, b) => a - b);
  const buildings = ordered.map(fraction => building.intervals.reduce((height, interval) =>
    fraction >= interval.from && fraction <= interval.to ? Math.max(height, interval.height) : height, 0));
  const elevations = await terrainData.sample(radioModel.traceFractions(start, end, ordered), signal);
  return { elevations, fractions: ordered, buildings, building, baseStep: length / (base.length - 1) };
}

function resolveAntennaHeight(ground, manual, roofSelected, roof, useNodeHeight, position) {
  const reported = position?.altitudeMsl;
  const usable = useNodeHeight && !roofSelected && Number.isFinite(reported);
  if (usable && reported > ground) {
    return { ground, aboveGround: reported - ground, msl: reported, reported, source: position.heightSource || 'позиция узла' };
  }
  const aboveGround = manual + (roofSelected ? roof ?? 0 : 0);
  return { ground, aboveGround, msl: ground + aboveGround, reported,
    source: roofSelected && roof != null ? 'крыша и мачта' : 'вручную', conflict: usable };
}

function analyzeRadioPath(samples, length, settings, positions = []) {
  const heights = [
    resolveAntennaHeight(samples.elevations[0], settings.heightA, settings.roofA, samples.building.roofs[0], settings.useNodeHeights, positions[0]),
    resolveAntennaHeight(samples.elevations.at(-1), settings.heightB, settings.roofB, samples.building.roofs[1], settings.useNodeHeights, positions[1]),
  ];
  return { ...radioModel.analyze(samples.elevations, length, heights[0].aboveGround, heights[1].aboveGround, settings.frequency, samples), heights };
}

function describeAntennaHeight(height, format) {
  const effective = `${format.format(height.msl)} м н.у.м. · ${format.format(height.aboveGround)} м над рельефом · ${height.source}`;
  const ground = `${effective}. Рельеф · ${format.format(height.ground)} м н.у.м.`;
  if (height.conflict) return `${ground} Узел сообщил ${format.format(height.reported)} м н.у.м., на уровне рельефа или ниже.`;
  return Number.isFinite(height.reported) && height.reported !== height.msl
    ? `${ground} Опубликованная высота · ${format.format(height.reported)} м н.у.м.` : ground;
}

function describeBuildingData(building, settings, format) {
  const text = [];
  if (building.state === 'complete') text.push(building.intervals.length
    ? 'Учтены высоты пересечённых контуров.' : 'В загруженных тайлах контуры вдоль трассы не найдены.');
  if (building.state === 'partial') text.push('Данные о зданиях доступны для части трассы.');
  if (building.state === 'unavailable') text.push('Тайлы зданий недоступны. Просвет рассчитан по рельефу.');
  if (building.state === 'limited') text.push('Проверка зданий вдоль трассы ограничена 10 км и 12 тайлами.');
  [settings.roofA, settings.roofB].forEach((enabled, index) => {
    if (!enabled) return;
    const height = building.roofs[index];
    const name = ['A', 'B'][index];
    text.push(height == null ? `Крыша ${name} не найдена. Высота антенны отсчитана от земли.` : `Крыша ${name} · около ${format.format(height)} м.`);
  });
  return text.join(' ');
}

function bindRadioProfile(recordProfile) {
  const panel = document.querySelector('#radio-panel');
  const settings = document.querySelector('#radio-settings');
  const form = document.querySelector('#radio-form');
  const status = document.querySelector('#radio-status');
  const result = document.querySelector('#radio-result');
  const buildingStatus = document.querySelector('#profile-buildings');
  const chart = document.querySelector('#terrain-chart');
  const observation = document.querySelector('#profile-observation');
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  let path = null;
  let request = null;
  let pending = null;
  let active = false;

  function writeStatus(text, tone = '') {
    if (status.textContent !== text) status.textContent = text;
    status.dataset.tone = tone;
  }

  function scheduleCalculation() {
    clearTimeout(pending);
    request?.abort();
    request = null;
    buildingStatus.hidden = true;
    if (!active) return;

    if (!path) {
      result.hidden = true;
      writeStatus('');
      return;
    }
    if (path.length < 10 || path.length > radioModel.maxProfileMeters) {
      result.hidden = true;
      writeStatus('Выберите точки на расстоянии от 10 м до 1 000 км.');
      return;
    }
    const editable = ['heightA', 'heightB', 'frequency', 'linkBudget'].filter(name => path.antennaSettings?.[name] == null);
    if (!editable.every(name => form.elements[name].checkValidity())) {
      result.hidden = true;
      writeStatus('Проверьте значения в полях параметров.', 'obstacle');
      return;
    }

    result.inert = true;
    writeStatus(result.hidden ? 'Загружаем высоты вдоль трассы…' : 'Обновляем профиль…');
    pending = setTimeout(calculate, 220);
  }

  function setEndpoints(start, end, positions, antennaSettings = null) {
    observation.hidden = true;
    settings.hidden = !start;
    panel.hidden = !start || !end;
    path = panel.hidden ? null : { start, end, positions, antennaSettings, length: radioModel.distance(start, end), samples: null };
    const accuracy = document.querySelector('#profile-position');
    const items = positions.flatMap((position, index) => position?.heightSource === 'ONEmesh'
      ? [`${['A', 'B'][index]} · ${describeOnemeshPosition(position)}`] : []);
    accuracy.hidden = !items.length;
    accuracy.textContent = items.length ? `${items.join(' · ')}. Размер ячейки дан с севера на юг. Рельеф и здания проверяются по опубликованной точке.` : '';
    scheduleCalculation();
  }

  form.addEventListener('input', scheduleCalculation);
  form.addEventListener('submit', event => event.preventDefault());

  async function calculate() {
    const currentPath = path;
    const controller = new AbortController();
    request = controller;
    const settings = { ...readRadioSettings(form), ...currentPath.antennaSettings };
    const mode = `${settings.includeBuildings}:${settings.roofA}:${settings.roofB}`;
    try {
      const { start, end, length } = currentPath;
      const samples = currentPath.mode === mode ? currentPath.samples : await sampleRadioPath(start, end, length, settings, controller.signal);
      controller.signal.throwIfAborted();
      currentPath.samples = samples;
      currentPath.mode = mode;
      const analysis = analyzeRadioPath(samples, length, settings, currentPath.positions);
      recordProfile(start, end, currentPath.positions, settings, analysis, samples.building.state);
      showAnalysis(analysis, length, settings, samples);
    } catch (error) {
      if (!controller.signal.aborted) {
        result.hidden = true;
        writeStatus(error.name === 'TimeoutError' || error instanceof TypeError
          ? 'Не удалось загрузить рельеф. Проверьте подключение и передвиньте точку.' : error.message, 'obstacle');
      }
    } finally {
      controller.abort();
      if (request === controller) request = null;
    }
  }

  function showAnalysis(analysis, length, settings, samples) {
    const { profile, clearance, opticalClearance, weakestIndex, pathLoss } = analysis;
    const verdict = radioModel.classifyLink(analysis, settings.linkBudget);
    const verdicts = {
      blocked: 'По модели рельеф перекрывает прямую видимость.', fresnel: 'Рельеф входит в расчётную зону Френеля.',
      'building-blocked': 'По модели здание перекрывает прямую видимость.', 'building-fresnel': 'Здание входит в расчётную зону Френеля.',
      budget: 'Бюджета линии не хватает даже в свободном пространстве.', clear: 'Расчётный просвет свободен в пределах проверенных данных.',
    };
    writeStatus(verdicts[verdict], verdict === 'clear' ? 'clear' : 'obstacle');

    for (const [index, letter] of ['a', 'b'].entries()) {
      document.querySelector(`#profile-height-${letter}`).textContent = describeAntennaHeight(analysis.heights[index], format);
    }
    document.querySelector('#optical-clearance').textContent = `${format.format(opticalClearance)} м`;
    document.querySelector('#fresnel-clearance').textContent = `${format.format(clearance)} м`;
    document.querySelector('#weak-point').textContent = `${format.format(profile[weakestIndex].fraction * length / 1000)} км`;
    document.querySelector('#path-loss').textContent = `${format.format(pathLoss)} дБ`;
    document.querySelector('#link-margin').textContent = `${format.format(settings.linkBudget - pathLoss)} дБ`;
    document.querySelector('#sample-step').textContent = `${format.format(samples.baseStep)} м`;
    buildingStatus.textContent = describeBuildingData(samples.building, settings, format);
    buildingStatus.hidden = !buildingStatus.textContent;
    drawChart(chart, profile, weakestIndex);
    result.hidden = false;
    result.inert = false;
  }

  return {
    setEndpoints,
    setActive(show) {
      if (active === show) return;
      active = show;
      scheduleCalculation();
    },
    setObservation({ title, sourceNote, lines }) {
      document.querySelector('#profile-observation-title').textContent = title;
      document.querySelector('#profile-observation-source').textContent = sourceNote;
      document.querySelector('#profile-observation-reports').replaceChildren(...lines.map(text => {
        const row = document.createElement('li');
        row.textContent = text;
        return row;
      }));
      observation.hidden = false;
    },
  };
}

function drawChart(canvas, profile, weakestIndex) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const min = Math.min(...profile.map(point => Math.min(point.terrain, point.fresnel)));
  const max = Math.max(...profile.map(point => Math.max(point.terrain, point.line)));
  const padding = Math.max(1, (max - min) * 0.1);
  const x = index => 24 + profile[index].fraction * (width - 48);
  const y = value => 18 + (max + padding - value) * (height - 58) / (max - min + 2 * padding);
  ctx.fillStyle = '#142028';
  ctx.fillRect(0, 0, width, height);

  function trace(key) {
    ctx.beginPath();
    ctx.moveTo(x(0), y(profile[0][key]));
    profile.forEach((point, index) => ctx.lineTo(x(index), y(point[key])));
  }

  trace('ground');
  ctx.lineTo(x(profile.length - 1), height - 33);
  ctx.lineTo(x(0), height - 33);
  ctx.closePath();
  ctx.fillStyle = '#43565e';
  ctx.fill();

  trace('terrain');
  for (let index = profile.length - 1; index >= 0; index--) ctx.lineTo(x(index), y(profile[index].ground));
  ctx.closePath();
  ctx.fillStyle = '#e99880';
  ctx.fill();

  ctx.lineWidth = 3;
  trace('ground');
  ctx.strokeStyle = '#a7b9bf';
  ctx.stroke();
  trace('line');
  ctx.strokeStyle = '#79e4bd';
  ctx.stroke();
  ctx.setLineDash([9, 6]);
  trace('fresnel');
  ctx.strokeStyle = '#f5ca87';
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(x(weakestIndex), y(profile[weakestIndex].terrain), 6, 0, Math.PI * 2);
  ctx.fillStyle = '#f5ca87';
  ctx.fill();
  ctx.fillStyle = '#eef5f3';
  ctx.font = '22px system-ui';
  ctx.textAlign = 'left';
  ctx.fillText('A', 24, height - 8);
  ctx.textAlign = 'right';
  ctx.fillText('B', width - 24, height - 8);
}
