function parseLoRaLog(text, now = Date.now()) {
  const transports = new Set([1, 2, 3, 4, 'TRANSPORT_LORA', 'TRANSPORT_LORA_ALT1', 'TRANSPORT_LORA_ALT2', 'TRANSPORT_LORA_ALT3']);
  const nodes = new Map();
  const reports = new Map();
  let accepted = 0;
  let rejected = 0;
  let synthetic = false;

  function endpoint(position) {
    if (!position || typeof position !== 'object') return null;
    const raw = String(position.id);
    const id = /^![0-9a-f]{8}$/i.test(raw) ? Number.parseInt(raw.slice(1), 16) : /^\d{1,10}$/.test(raw) ? Number(raw) : NaN;
    const { latitude, longitude } = position;
    if (id <= 0 || id >= 0xffffffff || !Number.isInteger(id) || !Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
    const name = typeof position.name === 'string' ? position.name.trim().slice(0, 80) : '';
    const altitudeMsl = Number.isFinite(position.altitudeMsl) && position.altitudeMsl >= -500 && position.altitudeMsl <= 9000 ? position.altitudeMsl : null;
    return { id: `${id}@${latitude},${longitude}`, number: id, latitude, longitude, altitudeMsl,
      heightSource: 'журнал LoRa', name: name || `!${id.toString(16).padStart(8, '0')}` };
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { rejected++; continue; }
    const from = endpoint(record?.from);
    const to = endpoint(record?.to);
    const observedAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(record?.observedAt)
      ? Date.parse(record.observedAt) : NaN;
    if (!from || !to || from.number === to.number || !Number.isFinite(observedAt) || observedAt > now
      || !transports.has(record.transportMechanism) || record.viaMqtt !== false
      || !Number.isInteger(record.hopStart) || record.hopStart < 1 || record.hopStart > 7 || record.hopLimit !== record.hopStart
      || !Number.isFinite(record.rxRssi)) {
      rejected++;
      continue;
    }

    accepted++;
    synthetic ||= record.synthetic === true;
    const key = `${from.id}|${to.id}`;
    const previous = reports.get(key);
    if (previous && previous.time >= observedAt) continue;
    nodes.set(from.id, from);
    nodes.set(to.id, to);
    reports.set(key, {
      from: from.id, to: to.id, reportedAt: new Date(observedAt).toISOString(), time: observedAt,
      rssi: record.rxRssi, snr: Number.isFinite(record.rxSnr) ? record.rxSnr : null, positions: [from, to],
      synthetic: record.synthetic === true,
    });
  }
  return { nodes: [...nodes.values()], reports: [...reports.values()], accepted, rejected, synthetic };
}

function bindRadioLogs(map, setPoint, onImport, openProfile) {
  const input = document.querySelector('#lora-log-file');
  const status = document.querySelector('#lora-import-status');
  const controls = document.querySelector('#lora-log-controls');
  const toggle = document.querySelector('#show-lora-links');
  let importId = 0;

  const layer = bindLinkLayer(map, setPoint, {
    layerId: 'direct-lora-links', toggle, ageLabel: document.querySelector('#lora-age-label'),
    age: document.querySelector('#lora-link-age'), status: document.querySelector('#lora-links-status'),
    title: 'Прямой приём LoRa', sourceNote: 'По загруженному журналу.', color: '#79e4bd', keepAgeVisible: true,
    beforeId: map.getLayer('onemesh-nodes') ? 'onemesh-nodes' : undefined,
    openProfile,
  });

  input.addEventListener('change', async () => {
    const [file] = input.files;
    if (!file) return;
    input.value = '';
    const currentImport = ++importId;
    if (file.size > 5 * 1024 * 1024) {
      status.textContent = 'Файл превышает 5 МБ. Выберите меньший журнал.';
      return;
    }
    try {
      const { nodes, reports, accepted, rejected, synthetic } = parseLoRaLog(await file.text());
      if (currentImport !== importId) return;
      controls.hidden = !accepted;
      toggle.checked = Boolean(accepted);
      layer.setData(nodes, reports);
      onImport(nodes, reports, synthetic);
      if (accepted) {
        const bounds = new maplibregl.LngLatBounds();
        const reference = nodes[0].longitude;
        for (const { longitude, latitude } of nodes) {
          bounds.extend([longitude + 360 * Math.round((reference - longitude) / 360), latitude]);
        }
        map.fitBounds(bounds, { padding: 48, maxZoom: 13 });
      }
      status.textContent = accepted ? `${synthetic ? 'Журнал содержит учебные записи. ' : ''}Принято: ${accepted}. Отклонено: ${rejected}.`
        : `Журнал не содержит подходящих записей. Отклонено: ${rejected}.`;
    } catch (error) {
      if (currentImport === importId) status.textContent = 'Не удалось прочитать файл журнала.';
      console.error(error);
    }
  });

  return {
    handleClick(event) {
      return layer.handleClick(event) || layer.closePopup();
    },
  };
}
