const radioRegions = new Map([
  [1, ['US', 902, 928]], [2, ['EU_433', 433, 434]], [3, ['EU_868', 869.4, 869.65]],
  [4, ['CN', 470, 510]], [5, ['JP', 920.5, 923.5]], [6, ['ANZ', 915, 928]],
  [7, ['KR', 920, 923]], [8, ['TW', 920, 925]], [9, ['RU', 868.7, 869.2]],
  [10, ['IN', 865, 867]], [11, ['NZ_865', 864, 868]], [12, ['TH', 920, 925]],
  [13, ['LORA_24', 2400, 2483.5]], [14, ['UA_433', 433, 434.7]], [16, ['MY_433', 433, 435]],
  [17, ['MY_919', 919, 924]], [18, ['SG_923', 917, 925]], [19, ['PH_433', 433, 434.7]],
  [20, ['PH_868', 868, 869.4]], [21, ['PH_915', 915, 918]], [22, ['ANZ_433', 433.05, 434.79]],
  [23, ['KZ_433', 433.075, 434.775]], [24, ['KZ_863', 863, 868]], [25, ['NP_865', 865, 868]],
  [26, ['BR_902', 902, 907.5]], [27, ['ITU1_2M', 144, 146]], [28, ['ITU2_2M', 144, 148]],
  [29, ['EU_866', 865.6, 867.6]],
]);
const radioPresets = [
  'LongFast', 'LongSlow', 'VeryLongSlow', 'MediumSlow', 'MediumFast',
  'ShortSlow', 'ShortFast', 'LongModerate', 'ShortTurbo', 'LongTurbo',
  'LiteFast', 'LiteSlow', 'NarrowFast', 'NarrowSlow', 'TinyFast', 'TinySlow', 'MediumTurbo',
];

function radioCompatibility(first, second) {
  const firstRegion = radioRegions.get(first?.radioRegion);
  const secondRegion = radioRegions.get(second?.radioRegion);
  const firstPreset = radioPresets[first?.modemPreset];
  const secondPreset = radioPresets[second?.modemPreset];
  if (!first?.defaultChannel || !second?.defaultChannel) return { state: 'unknown', label: 'Совместимость эфира неизвестна' };
  if (firstRegion && secondRegion && (firstRegion[2] <= secondRegion[1] || secondRegion[2] <= firstRegion[1])) {
    return { state: 'conflict', label: `Разные диапазоны · ${firstRegion[0]} и ${secondRegion[0]}` };
  }
  if (firstPreset && secondPreset && firstPreset !== secondPreset) {
    return { state: 'conflict', label: `Разные пресеты · ${firstPreset} и ${secondPreset}` };
  }
  if (firstRegion && firstRegion === secondRegion && firstPreset && firstPreset === secondPreset) {
    return { state: 'matching', label: 'Опубликованные настройки совпадают', frequency: (firstRegion[1] + firstRegion[2]) / 2 };
  }
  return { state: 'unknown', label: 'Совместимость эфира неизвестна' };
}

function onemeshPositionAccuracy(position) {
  if (position?.heightSource !== 'ONEmesh') return null;
  return position.precisionBits ? 2 ** (32 - position.precisionBits) * 0.01112 : null;
}

function describeOnemeshPosition(position) {
  const width = onemeshPositionAccuracy(position);
  if (width === null) return 'Точность неизвестна';
  if (width < 1) return 'Ячейка меньше 1 м';
  const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  return width >= 1000 ? `Ячейка ≈ ${format.format(width / 1000)} км` : `Ячейка ≈ ${format.format(width)} м`;
}

const radioModel = (() => {
  const radians = Math.PI / 180;
  const earthRadius = 6371008.8;
  const lightSpeed = 299792458;
  const maxProfileMeters = 1_000_000;

  function freeSpaceRange(budget, frequencyMHz) {
    return lightSpeed / (4 * Math.PI * frequencyMHz * 1e6) * 10 ** (budget / 20);
  }

  function distance(start, end) {
    const latitude = Math.sin((end.lat - start.lat) * radians / 2) ** 2;
    const longitude = Math.sin((end.lng - start.lng) * radians / 2) ** 2;
    const haversine = latitude + longitude * Math.cos(start.lat * radians) * Math.cos(end.lat * radians);
    return earthRadius * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, haversine))));
  }

  function offset(start, east, north) {
    const latitude = start.lat * radians;
    const bearing = Math.atan2(east, north);
    const angle = Math.hypot(east, north) / earthRadius;
    const target = Math.asin(Math.sin(latitude) * Math.cos(angle) + Math.cos(latitude) * Math.sin(angle) * Math.cos(bearing));
    const longitude = start.lng + Math.atan2(Math.sin(bearing) * Math.sin(angle) * Math.cos(latitude),
      Math.cos(angle) - Math.sin(latitude) * Math.sin(target)) / radians;
    return { lng: ((longitude + 180) % 360 + 360) % 360 - 180, lat: target / radians };
  }

  function traceFractions(start, end, fractions) {
    const startLatitude = start.lat * radians;
    const endLatitude = end.lat * radians;
    const longitude = (end.lng - start.lng) * radians;
    const bearing = Math.atan2(Math.sin(longitude) * Math.cos(endLatitude),
      Math.cos(startLatitude) * Math.sin(endLatitude) - Math.sin(startLatitude) * Math.cos(endLatitude) * Math.cos(longitude));
    const angularDistance = distance(start, end) / earthRadius;
    return fractions.map(fraction => {
      if (fraction === 0) return start;
      if (fraction === 1) return end;
      const arc = angularDistance * fraction;
      const sine = Math.sin(startLatitude) * Math.cos(arc) + Math.cos(startLatitude) * Math.sin(arc) * Math.cos(bearing);
      const latitude = Math.asin(Math.max(-1, Math.min(1, sine)));
      const offset = Math.atan2(Math.sin(bearing) * Math.sin(arc) * Math.cos(startLatitude), Math.cos(arc) - Math.sin(startLatitude) * Math.sin(latitude));
      const lng = (start.lng + offset / radians + 540) % 360 - 180;
      return { lng, lat: latitude / radians };
    });
  }

  function trace(start, end, segments) {
    return traceFractions(start, end, Array.from({ length: segments + 1 }, (_, index) => index / segments));
  }

  function lineGeometry(points) {
    const lines = [[[points[0].lng, points[0].lat]]];
    for (let index = 1; index < points.length; index++) {
      const previous = points[index - 1];
      const point = points[index];
      const delta = point.lng - previous.lng;
      if (Math.abs(delta) > 180) {
        const boundary = delta < 0 ? 180 : -180;
        const wrappedLongitude = point.lng + 2 * boundary;
        const fraction = (boundary - previous.lng) / (wrappedLongitude - previous.lng || 1);
        const latitude = previous.lat + fraction * (point.lat - previous.lat);
        lines.at(-1).push([boundary, latitude]);
        lines.push([[-boundary, latitude]]);
      }
      lines.at(-1).push([point.lng, point.lat]);
    }
    return { type: 'MultiLineString', coordinates: lines };
  }

  function analyze(elevations, length, heightA, heightB, frequencyMHz, { fractions, buildings } = {}) {
    const wavelength = lightSpeed / (frequencyMHz * 1e6);
    const antennaA = elevations[0] + heightA;
    const antennaB = elevations.at(-1) + heightB;
    const effectiveRadius = earthRadius * 4 / 3;
    let weakestIndex = 0;
    const profile = elevations.map((elevation, index) => {
      const fraction = fractions?.[index] ?? index / (elevations.length - 1);
      const fromA = length * fraction;
      const fromB = length - fromA;
      const ground = elevation + fromA * fromB / (2 * effectiveRadius);
      const terrain = ground + (buildings?.[index] ?? 0);
      const line = antennaA + fraction * (antennaB - antennaA);
      const fresnelRadius = Math.sqrt(wavelength * fromA * fromB / length);
      return { fraction, ground, terrain, line, fresnel: line - 0.6 * fresnelRadius };
    });
    let clearance = Infinity;
    let opticalClearance = Infinity;
    let groundClearance = Infinity;
    let groundOpticalClearance = Infinity;
    profile.forEach(({ ground, terrain, line, fresnel }, index) => {
      opticalClearance = Math.min(opticalClearance, line - terrain);
      groundOpticalClearance = Math.min(groundOpticalClearance, line - ground);
      groundClearance = Math.min(groundClearance, fresnel - ground);
      if (fresnel - terrain < clearance) {
        clearance = fresnel - terrain;
        weakestIndex = index;
      }
    });
    const pathLoss = 20 * Math.log10(4 * Math.PI * length / wavelength);
    return { profile, clearance, opticalClearance, groundClearance, groundOpticalClearance, weakestIndex, pathLoss };
  }

  function profileFractions(length) {
    const segments = Math.min(480, Math.max(12, Math.ceil(length / 35)));
    return Array.from({ length: segments + 1 }, (_, index) => index / segments);
  }

  function classifyLink(analysis, budget) {
    if (analysis.opticalClearance <= 0) return analysis.groundOpticalClearance > 0 ? 'building-blocked' : 'blocked';
    if (budget < analysis.pathLoss) return 'budget';
    if (analysis.clearance < 0) return analysis.groundClearance >= 0 ? 'building-fresnel' : 'fresnel';
    return 'clear';
  }

  return { distance, offset, trace, traceFractions, lineGeometry, analyze, profileFractions, classifyLink, maxProfileMeters, freeSpaceRange };
})();
