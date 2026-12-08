const radioModel = (() => {
  const radians = Math.PI / 180;
  const earthRadius = 6371008.8;
  const lightSpeed = 299792458;

  function distance(start, end) {
    const latitude = Math.sin((end.lat - start.lat) * radians / 2) ** 2;
    const longitude = Math.sin((end.lng - start.lng) * radians / 2) ** 2;
    const haversine = latitude + longitude * Math.cos(start.lat * radians) * Math.cos(end.lat * radians);
    return earthRadius * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, haversine))));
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
    if (analysis.clearance < 0) return analysis.groundClearance >= 0 ? 'building-fresnel' : 'fresnel';
    if (budget < analysis.pathLoss) return 'budget';
    return 'clear';
  }

  return { distance, trace, traceFractions, lineGeometry, analyze, profileFractions, classifyLink };
})();
