function reportsInPeriod(reports, period, now = Date.now()) {
  const cutoff = period === 'all' ? -Infinity : now - Number(period) * 86400000;
  return reports.filter(({ reportedAt }) => {
    const time = Date.parse(reportedAt);
    return time >= cutoff && time <= now;
  });
}

function bindLinkLayer(map, setPoint, { layerId, toggle, ageLabel, age, status, title, sourceNote, color, dash, beforeId, keepAgeVisible = false }) {
  const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  const numberFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
  const popup = new maplibregl.Popup({ className: 'node-popup', offset: 10, closeOnClick: false });
  const links = new Map();
  let nodes = new Map();
  let reports = [];

  map.addSource(layerId, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: layerId, type: 'line', source: layerId, layout: { visibility: 'none' }, paint: {
    'line-color': color, 'line-width': 2.5, 'line-opacity': 0.82, ...(dash ? { 'line-dasharray': dash } : {}),
  } }, beforeId);

  function renderLinks() {
    const show = toggle.checked;
    ageLabel.hidden = !show && !keepAgeVisible;
    status.hidden = !show;
    map.setLayoutProperty(layerId, 'visibility', show ? 'visible' : 'none');
    popup.remove();
    if (!show) return;

    links.clear();
    for (const report of reportsInPeriod(reports, age.value)) {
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
      ? `${numberFormat.format(features.length)} пар в выбранном периоде. ${sourceNote}`
      : 'За выбранный период нет связей между разными позициями.';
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
    const heading = document.createElement('h3');
    heading.textContent = title;
    const description = document.createElement('p');
    description.textContent = `${numberFormat.format(link.distance / 1000)} км между позициями. ${sourceNote}`;
    const observations = document.createElement('ul');
    observations.className = 'link-reports';
    for (const report of link.reports) {
      const entry = document.createElement('li');
      const snr = report.snr === null ? 'SNR неизвестен' : `SNR ${numberFormat.format(report.snr)} дБ`;
      const rssi = report.rssi === undefined ? '' : ` · RSSI ${numberFormat.format(report.rssi)} дБм`;
      entry.textContent = `${nodeName(report.to)} слышал ${nodeName(report.from)} · ${snr}${rssi} · ${dateFormat.format(new Date(report.reportedAt))}`;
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
    content.append(heading, description, observations, analyze);
    popup.setLngLat(event.lngLat).setDOMContent(content).addTo(map);
    return true;
  }

  toggle.addEventListener('change', renderLinks);
  age.addEventListener('change', renderLinks);
  return {
    setData(positions, observations) {
      nodes = new Map(positions.map(node => [node.id, node]));
      reports = observations;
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
