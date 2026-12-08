function bindRadioProfile() {
  const panel = document.querySelector('#radio-panel');
  const form = document.querySelector('#radio-form');
  const status = document.querySelector('#radio-status');
  const result = document.querySelector('#radio-result');
  const chart = document.querySelector('#terrain-chart');
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  let path = null;
  let request = null;
  let pending = null;

  function writeStatus(text, tone = '') {
    if (status.textContent !== text) status.textContent = text;
    status.dataset.tone = tone;
  }

  function scheduleCalculation() {
    clearTimeout(pending);
    request?.abort();
    request = null;

    if (!path) {
      result.hidden = true;
      writeStatus('');
      return;
    }
    if (path.length < 10 || path.length > 1000000) {
      result.hidden = true;
      writeStatus('Выберите точки на расстоянии от 10 м до 1 000 км.');
      return;
    }
    if (!form.checkValidity()) {
      result.hidden = true;
      writeStatus('Проверьте значения в полях параметров.', 'obstacle');
      return;
    }

    result.inert = true;
    writeStatus(result.hidden ? 'Загружаем высоты вдоль трассы…' : 'Обновляем профиль…');
    pending = setTimeout(calculate, 220);
  }

  function setEndpoints(start, end) {
    panel.hidden = !start || !end;
    path = panel.hidden ? null : { start, end, length: radioModel.distance(start, end), elevations: null };
    scheduleCalculation();
  }

  form.addEventListener('input', scheduleCalculation);
  form.addEventListener('submit', event => event.preventDefault());

  async function calculate() {
    const currentPath = path;
    const controller = new AbortController();
    request = controller;
    const heightA = form.elements.heightA.valueAsNumber;
    const heightB = form.elements.heightB.valueAsNumber;
    const frequency = form.elements.frequency.valueAsNumber;
    const linkBudget = form.elements.linkBudget.valueAsNumber;
    try {
      const { start, end, length } = currentPath;
      const segments = Math.min(480, Math.max(12, Math.ceil(length / 35)));
      const elevations = currentPath.elevations ?? await terrainData.sample(radioModel.trace(start, end, segments), controller.signal);
      controller.signal.throwIfAborted();
      currentPath.elevations = elevations;
      const analysis = radioModel.analyze(elevations, length, heightA, heightB, frequency);
      showAnalysis(analysis, length, linkBudget);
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

  function showAnalysis(analysis, length, linkBudget) {
    const { profile, clearance, opticalClearance, weakestIndex, pathLoss } = analysis;
    if (opticalClearance <= 0) writeStatus('Рельеф перекрывает прямую видимость.', 'obstacle');
    else if (clearance < 0) writeStatus('Рельеф входит в расчётную зону Френеля.', 'obstacle');
    else if (linkBudget < pathLoss) writeStatus('Бюджета линии не хватает даже в свободном пространстве.', 'obstacle');
    else writeStatus('Расчётный просвет свободен от рельефа.', 'clear');

    const step = length / (profile.length - 1);
    document.querySelector('#optical-clearance').textContent = `${format.format(opticalClearance)} м`;
    document.querySelector('#fresnel-clearance').textContent = `${format.format(clearance)} м`;
    document.querySelector('#weak-point').textContent = `${format.format(weakestIndex * step / 1000)} км`;
    document.querySelector('#path-loss').textContent = `${format.format(pathLoss)} дБ`;
    document.querySelector('#link-margin').textContent = `${format.format(linkBudget - pathLoss)} дБ`;
    document.querySelector('#sample-step').textContent = `${format.format(step)} м`;
    drawChart(chart, profile, weakestIndex);
    result.hidden = false;
    result.inert = false;
  }

  return { setEndpoints };
}

function drawChart(canvas, profile, weakestIndex) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const min = Math.min(...profile.map(point => Math.min(point.terrain, point.fresnel)));
  const max = Math.max(...profile.map(point => Math.max(point.terrain, point.line)));
  const padding = Math.max(1, (max - min) * 0.1);
  const x = index => 24 + index * (width - 48) / (profile.length - 1);
  const y = value => 18 + (max + padding - value) * (height - 58) / (max - min + 2 * padding);
  ctx.fillStyle = '#142028';
  ctx.fillRect(0, 0, width, height);

  function trace(key) {
    ctx.beginPath();
    ctx.moveTo(x(0), y(profile[0][key]));
    profile.forEach((point, index) => ctx.lineTo(x(index), y(point[key])));
  }

  trace('terrain');
  ctx.lineTo(x(profile.length - 1), height - 33);
  ctx.lineTo(x(0), height - 33);
  ctx.closePath();
  ctx.fillStyle = '#43565e';
  ctx.fill();

  ctx.lineWidth = 3;
  trace('terrain');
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
