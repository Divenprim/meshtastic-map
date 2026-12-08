function bindReportedLinks(map, setPoint) {
  const layerId = 'onemesh-neighbor-links';
  const toggle = document.querySelector('#show-links');
  const ageLabel = document.querySelector('#link-age-label');
  const age = document.querySelector('#link-age');
  const status = document.querySelector('#links-status');
  const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  const numberFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
  const popup = new maplibregl.Popup({ className: 'node-popup', offset: 10, closeOnClick: false });
  const links = new Map();
  let nodes = new Map();
  let reports = [];

  map.addSource(layerId, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: layerId, type: 'line', source: layerId, layout: { visibility: 'none' }, paint: {
    'line-color': '#c5b2ff', 'line-width': 2, 'line-opacity': 0.72, 'line-dasharray': [2, 1.4],
  } }, 'onemesh-nodes');

  function renderLinks() {
    const show = toggle.checked;
    ageLabel.hidden = status.hidden = !show;
    map.setLayoutProperty(layerId, 'visibility', show ? 'visible' : 'none');
    popup.remove();
    if (!show) return;

    const now = Date.now();
    const cutoff = now - Number(age.value) * 86400000;
    links.clear();
    for (const report of reports) {
      const time = Date.parse(report.reportedAt);
      if (!Number.isFinite(time) || time < cutoff || time > now) continue;
      const [a, b] = [report.from, report.to].sort();
      const key = `${a}:${b}`;
      if (links.has(key)) {
        links.get(key).reports.push(report);
        continue;
      }
      const first = nodes.get(a);
      const second = nodes.get(b);
      if (!first || !second) continue;
      const start = { lng: first.longitude, lat: first.latitude };
      const end = { lng: second.longitude, lat: second.latitude };
      const distance = radioModel.distance(start, end);
      if (distance === 0) continue;
      links.set(key, { first, second, start, end, distance, reports: [report] });
    }

    const features = [...links].map(([key, link]) => ({
      type: 'Feature', properties: { key },
      geometry: radioModel.lineGeometry(radioModel.trace(link.start, link.end, Math.min(20, Math.ceil(link.distance / 25000)))),
    }));
    map.getSource(layerId).setData({ type: 'FeatureCollection', features });
    status.textContent = features.length
      ? `${numberFormat.format(features.length)} пар узлов · транспорт не указан.`
      : 'За выбранный период нет отчётов между узлами с разными позициями.';
  }

  function nodeName(id) {
    return nodes.get(id)?.name || `!${Number(id).toString(16).padStart(8, '0')}`;
  }

  function handleClick(event) {
    if (!toggle.checked) return false;
    const { x, y } = event.point;
    const [feature] = map.queryRenderedFeatures([[x - 4, y - 4], [x + 4, y + 4]], { layers: [layerId] });
    if (!feature) return false;
    const link = links.get(feature.properties.key);
    if (!link) return false;

    const content = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = 'Отчёты о соседях';
    const description = document.createElement('p');
    description.textContent = `${numberFormat.format(link.distance / 1000)} км между опубликованными позициями. Транспорт не указан.`;
    const observations = document.createElement('ul');
    observations.className = 'link-reports';
    for (const report of link.reports) {
      const entry = document.createElement('li');
      const snr = report.snr === null ? 'SNR неизвестен' : `SNR ${numberFormat.format(report.snr)} дБ`;
      entry.textContent = `${nodeName(report.to)} слышал ${nodeName(report.from)} · ${snr} · отчёт ${dateFormat.format(new Date(report.reportedAt))}`;
      observations.append(entry);
    }
    const analyze = document.createElement('button');
    analyze.type = 'button';
    analyze.className = 'text-button';
    analyze.textContent = 'Рассчитать профиль A–B';
    analyze.addEventListener('click', () => {
      setPoint(new maplibregl.LngLat(link.start.lng, link.start.lat), 0);
      setPoint(new maplibregl.LngLat(link.end.lng, link.end.lat), 1);
      popup.remove();
    });
    content.append(title, description, observations, analyze);
    popup.setLngLat(event.lngLat).setDOMContent(content).addTo(map);
    return true;
  }

  toggle.addEventListener('change', renderLinks);
  age.addEventListener('change', renderLinks);
  return {
    setData(positions, observations) {
      nodes = new Map(positions.map(node => [node.id, node]));
      reports = observations;
      document.querySelector('#neighbor-links').hidden = false;
      renderLinks();
    },
    handleClick,
    closePopup() {
      const open = popup.isOpen();
      popup.remove();
      return open;
    },
  };
}
