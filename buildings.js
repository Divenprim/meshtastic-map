const buildingData = (() => {
  const zoom = 14;
  const size = 2 ** zoom;
  const limit = 85.05112878;
  const cache = new Map();
  let template;

  function project(point) {
    const radians = point.lat * Math.PI / 180;
    return [(point.lng + 180) * size / 360, (1 - Math.asinh(Math.tan(radians)) / Math.PI) * size / 2];
  }

  function tileKey(x, y) {
    return `${(x + size) % size}/${Math.max(0, Math.min(size - 1, y))}`;
  }

  function pointInRings(x, y, rings) {
    let inside = false;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [ax, ay] = ring[j];
        const [bx, by] = ring[i];
        if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
      }
    }
    return inside;
  }

  function cross(ax, ay, bx, by) {
    return ax * by - ay * bx;
  }

  function clipToBuilding(segment, building) {
    const { x, y, dx, dy, start, end } = segment;
    const [left, top, right, bottom] = building.bounds;
    if (Math.max(x, x + dx) < left || Math.min(x, x + dx) > right
      || Math.max(y, y + dy) < top || Math.min(y, y + dy) > bottom) return [];

    const cuts = [0, 1];
    for (const ring of building.rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [ax, ay] = ring[j];
        const [bx, by] = ring[i];
        const ex = bx - ax;
        const ey = by - ay;
        const divisor = cross(dx, dy, ex, ey);
        if (!divisor) continue;
        const along = cross(ax - x, ay - y, ex, ey) / divisor;
        const across = cross(ax - x, ay - y, dx, dy) / divisor;
        if (along > 0 && along < 1 && across >= 0 && across <= 1) cuts.push(along);
      }
    }
    cuts.sort((a, b) => a - b);
    const intervals = [];
    for (let i = 1; i < cuts.length; i++) {
      const [from, to] = [cuts[i - 1], cuts[i]];
      const midpoint = (from + to) / 2;
      if (to > from && pointInRings(x + dx * midpoint, y + dy * midpoint, building.rings)) {
        intervals.push({ from: start + (end - start) * from, to: start + (end - start) * to, height: building.height });
      }
    }
    return intervals;
  }

  function tilesAlong(points) {
    const tiles = new Map();
    let [x, y] = project(points[0]);
    for (let index = 1; index < points.length; index++) {
      const [rawX, nextY] = project(points[index]);
      const nextX = rawX + size * Math.round((x - rawX) / size);
      const dx = nextX - x;
      const dy = nextY - y;
      const cuts = [0, 1];
      for (const [from, to] of [[x, nextX], [y, nextY]]) {
        for (let border = Math.floor(Math.min(from, to)) + 1; border < Math.max(from, to); border++) {
          cuts.push((border - from) / (to - from));
        }
      }
      cuts.sort((a, b) => a - b);
      for (let i = 1; i < cuts.length; i++) {
        const [a, b] = [cuts[i - 1], cuts[i]];
        if (b === a) continue;
        const tileX = Math.floor(x + dx * (a + b) / 2);
        const tileY = Math.floor(y + dy * (a + b) / 2);
        const key = tileKey(tileX, tileY);
        if (!tiles.has(key)) tiles.set(key, []);
        tiles.get(key).push({ x: x + dx * a - tileX, y: y + dy * a - tileY, dx: dx * (b - a), dy: dy * (b - a),
          start: (index - 1 + a) / (points.length - 1), end: (index - 1 + b) / (points.length - 1) });
      }
      x = nextX;
      y = nextY;
    }
    return tiles;
  }

  async function load(key, signal) {
    if (cache.has(key)) return cache.get(key);
    const timed = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
    if (!template) {
      const metadata = await fetch('https://tiles.openfreemap.org/planet', { signal: timed });
      if (!metadata.ok) throw new Error('Векторные тайлы недоступны.');
      const tilejson = await metadata.json();
      template = tilejson.tiles[0];
    }
    const [x, y] = key.split('/');
    const response = await fetch(template.replace('{z}', zoom).replace('{x}', x).replace('{y}', y), { signal: timed });
    if (!response.ok) throw new Error('Не удалось получить тайл зданий.');

    const buffer = new Uint8Array(await response.arrayBuffer());
    const layer = new buildingTile.VectorTile(new buildingTile.Pbf(buffer)).layers.building;
    const buildings = [];
    for (let index = 0; index < (layer?.length ?? 0); index++) {
      const feature = layer.feature(index);
      const { render_height: height, hide_3d: hidden } = feature.properties;
      if (feature.type !== 3 || hidden === true || !Number.isFinite(height) || height <= 0) continue;
      const extent = feature.extent;
      buildings.push({ height, bounds: feature.bbox().map(value => value / extent),
        rings: feature.loadGeometry().map(ring => ring.map(({ x, y }) => [x / extent, y / extent])) });
    }
    signal.throwIfAborted();
    cache.set(key, buildings);
    if (cache.size > 24) cache.delete(cache.keys().next().value);
    return buildings;
  }

  async function inspect(start, end, length, { includeBuildings, roofA, roofB }, signal) {
    const intervalLimit = 12;
    const outside = [start, end].some(point => Math.abs(point.lat) > limit);
    let state = includeBuildings ? 'complete' : 'off';
    let segments = new Map();
    if (includeBuildings && (length > 10000 || outside)) state = 'limited';
    if (state === 'complete') {
      segments = tilesAlong(radioModel.trace(start, end, Math.max(1, Math.ceil(length / 150))));
      if (segments.size > intervalLimit) {
        state = 'limited';
        segments.clear();
      }
    }

    const endpointTiles = [start, end].map((point, index) => {
      if (!(index === 0 ? roofA : roofB) || Math.abs(point.lat) > limit) return null;
      const [x, y] = project(point);
      return { key: tileKey(Math.floor(x), Math.floor(y)), x: x % 1, y: y % 1 };
    });
    const keys = new Set([...segments.keys(), ...endpointTiles.filter(Boolean).map(endpoint => endpoint.key)]);
    const loaded = new Map();
    const intervals = [];
    for (const key of keys) {
      try {
        const buildings = await load(key, signal);
        loaded.set(key, buildings);
        for (const segment of segments.get(key) ?? []) {
          for (const building of buildings) intervals.push(...clipToBuilding(segment, building));
        }
      } catch {
        signal.throwIfAborted();
        if (segments.has(key)) state = 'partial';
      }
    }
    if (state === 'partial' && ![...segments.keys()].some(key => loaded.has(key))) state = 'unavailable';

    const roofs = endpointTiles.map(endpoint => {
      if (!endpoint || !loaded.has(endpoint.key)) return null;
      const { x, y } = endpoint;
      let highest = null;
      for (const building of loaded.get(endpoint.key)) {
        if (pointInRings(x, y, building.rings)) highest = Math.max(highest ?? 0, building.height);
      }
      return highest;
    });
    return { state, intervals, roofs };
  }

  return { inspect };
})();
