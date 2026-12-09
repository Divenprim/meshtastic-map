function reportsInPeriod(reports, period, now = Date.now()) {
  const cutoff = period === 'all' ? -Infinity : now - Number(period) * 86400000;
  return reports.filter(({ reportedAt }) => {
    const time = Date.parse(reportedAt);
    return time >= cutoff && time <= now;
  });
}

function bindLinkLayer(map, setPoint, { layerId, toggle, ageLabel, age, status, title, sourceNote, color, dash, beforeId, keepAgeVisible = false, openProfile }) {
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
    const lines = link.reports.map(report => {
      const snr = report.snr === null ? 'SNR неизвестен' : `SNR ${numberFormat.format(report.snr)} дБ`;
      const rssi = report.rssi === undefined ? '' : ` · RSSI ${numberFormat.format(report.rssi)} дБм`;
      const sample = report.synthetic ? ' · учебная запись' : '';
      return `${nodeName(report.to)} слышал ${nodeName(report.from)} · ${snr}${rssi} · ${dateFormat.format(new Date(report.reportedAt))}${sample}`;
    });
    for (const line of lines) {
      const entry = document.createElement('li');
      entry.textContent = line;
      observations.append(entry);
    }
    const analyze = document.createElement('button');
    analyze.type = 'button';
    analyze.className = 'text-button';
    analyze.textContent = 'Рассчитать профиль A–B';
    analyze.addEventListener('click', () => {
      const newest = link.reports.reduce((a, b) => a.reportedAt >= b.reportedAt ? a : b);
      for (const [index, id] of [newest.from, newest.to].entries()) {
        const node = newest.positions?.[index] ?? nodes.get(id);
        setPoint(new maplibregl.LngLat(node.longitude, node.latitude), index,
          layerId === 'direct-lora-links' ? id : null, nodeName(id), node);
      }
      popup.remove();
      openProfile({ title, sourceNote, lines });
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
