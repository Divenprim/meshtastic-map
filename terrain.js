const terrainData = (() => {
  const source = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
  const tiles = new Map();
  const tileSize = 256;
  const latitudeLimit = 85.05112878;

  function pixel(point, zoom) {
    const size = tileSize * 2 ** zoom;
    const latitude = point.lat * Math.PI / 180;
    const x = Math.floor(((point.lng + 180) / 360) * size);
    const y = Math.floor((1 - Math.asinh(Math.tan(latitude)) / Math.PI) / 2 * size);
    return { x: (x + size) % size, y: Math.min(size - 1, Math.max(0, y)) };
  }

  async function loadTile(key, signal) {
    const cached = tiles.get(key);
    if (cached) return cached;
    const response = await fetch(`${source}/${key}.png`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    });
    if (!response.ok) throw new Error(`Высоты недоступны (${response.status}).`);
    const bitmap = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none' });
    let pixels;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = tileSize;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      pixels = context.getImageData(0, 0, tileSize, tileSize).data;
    } finally {
      bitmap.close();
    }
    signal.throwIfAborted();
    tiles.set(key, pixels);
    if (tiles.size > 64) tiles.delete(tiles.keys().next().value);
    return pixels;
  }

  async function sample(points, signal) {
    if (points.some(point => Math.abs(point.lat) > latitudeLimit)) {
      throw new Error('В полярной области для этой линии нет данных высот.');
    }
    let zoom = 13;
    let locations;
    let keys;
    do {
      locations = points.map(point => {
        const { x, y } = pixel(point, zoom);
        return { key: `${zoom}/${Math.floor(x / tileSize)}/${Math.floor(y / tileSize)}`, offset: ((y % tileSize) * tileSize + x % tileSize) * 4 };
      });
      keys = [...new Set(locations.map(location => location.key))];
      if (keys.length <= 18) break;
      zoom--;
    } while (zoom >= 0);

    const loaded = new Map();
    for (let index = 0; index < keys.length; index += 6) {
      signal.throwIfAborted();
      await Promise.all(keys.slice(index, index + 6).map(async key => loaded.set(key, await loadTile(key, signal))));
    }
    const elevations = locations.map(({ key, offset }) => {
      const data = loaded.get(key);
      if (!data[offset + 3]) throw new Error('Данные высот для части трассы отсутствуют.');
      return data[offset] * 256 + data[offset + 1] + data[offset + 2] / 256 - 32768;
    });
    return elevations;
  }

  return { sample };
})();
