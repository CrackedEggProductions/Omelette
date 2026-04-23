const { defaultWorkingSettings, normalizePatternName, normalizeWorkingSettings } = require('./frame-contract');

const DEFAULT_FRAME_OUTPUT = { width: 1600, height: 1045 };

function clamp(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, numeric));
}

function sanitizeFrameSettings(settings = {}) {
  const defaults = defaultWorkingSettings();
  const normalized = normalizeWorkingSettings(settings);
  return {
    ...normalized,
    backgroundBand: clamp(normalized.backgroundBand, 0, 125, defaults.backgroundBand),
    border_width: clamp(normalized.border_width, 10, 25, defaults.border_width),
    patternDensity: clamp(normalized.patternDensity, 10, 100, defaults.patternDensity),
    iconScalePercent: clamp(normalized.iconScalePercent, 10, 100, defaults.iconScalePercent),
    iconOpacityPercent: clamp(normalized.iconOpacityPercent, 0, 100, defaults.iconOpacityPercent)
  };
}

function normalizeHexColor(value, fallback = '#000000') {
  const raw = String(value || '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    return `#${raw.toUpperCase()}`;
  }
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw.split('').map((char) => `${char}${char}`).join('').toUpperCase()}`;
  }
  return fallback;
}

function sanitizeRecipeColors(colors = [], fallback = []) {
  const defaults = Array.isArray(fallback) ? fallback : [];
  return [0, 1, 2].map((index) => normalizeHexColor(colors[index], defaults[index] || '#000000'));
}

function usesGradientPattern(patternId) {
  return patternId === 'top-to-bottom-gradient' || patternId === 'side-to-side-gradient';
}

function normalizeSelectedPatternNames(patternNames = [], fallbackPatternName = defaultWorkingSettings().pattern_mode) {
  const source = Array.isArray(patternNames) ? patternNames : [patternNames];
  const normalized = source
    .map((name) => normalizePatternName(name))
    .filter((name, index, collection) => Boolean(name) && collection.indexOf(name) === index);
  if (normalized.length) {
    return normalized;
  }
  return [normalizePatternName(fallbackPatternName)];
}

function resolveExecutionPatterns(settings = {}, seedInput = 'omelette-frame-patterns') {
  const selectedPatternNames = normalizeSelectedPatternNames(settings.selectedPatternNames || [settings.pattern_mode], settings.pattern_mode);
  const random = createSeededRandom(`${seedInput}:${selectedPatternNames.join(',')}`);
  return [selectedPatternNames[Math.floor(random() * selectedPatternNames.length)] || selectedPatternNames[0]];
}

function resolveRecipeColors(settings = {}, seedInput = 'omelette-frame-recipe') {
  const defaults = defaultWorkingSettings();
  const borderColors = sanitizeRecipeColors(settings.borderColors, defaults.borderColors);
  const backgroundColors = sanitizeRecipeColors(settings.backgroundColors, defaults.backgroundColors);
  const patternColors = sanitizeRecipeColors(settings.patternColors, defaults.patternColors);
  const random = createSeededRandom(seedInput);
  const pickIndex = (indices, colors, usedColors = new Set()) => {
    const preferred = indices.filter((index) => !usedColors.has(colors[index]));
    const pool = preferred.length ? preferred : indices;
    const picked = pool[Math.floor(random() * pool.length)];
    return Number.isInteger(picked) ? picked : indices[0];
  };

  const allIndices = [0, 1, 2];
  const borderIndex = pickIndex(allIndices, borderColors);
  const usedColors = new Set([borderColors[borderIndex]]);
  const backgroundIndices = allIndices.filter((index) => index !== borderIndex);
  const backgroundIndex = pickIndex(backgroundIndices, backgroundColors, usedColors);
  usedColors.add(backgroundColors[backgroundIndex]);
  const patternIndices = allIndices.filter((index) => index !== borderIndex && index !== backgroundIndex);
  const patternIndex = pickIndex(patternIndices, patternColors, usedColors);
  const patternColor = patternColors[patternIndex];
  const backgroundColor = backgroundColors[backgroundIndex];

  return {
    backgroundColor,
    backgroundIndex,
    borderColor: borderColors[borderIndex],
    borderIndex,
    patternColor,
    patternGradientColor: usesGradientPattern(settings.pattern_mode) ? backgroundColor : patternColor,
    patternIndex
  };
}

function backgroundBandPixels(value) {
  return clamp(value, 0, 125, defaultWorkingSettings().backgroundBand);
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function createSeededRandom(seedInput) {
  let seed = 0;
  const source = String(seedInput || 'omelette-frame');
  for (let index = 0; index < source.length; index += 1) {
    seed = (seed * 31 + source.charCodeAt(index)) >>> 0;
  }
  if (seed === 0) {
    seed = 0x12345678;
  }
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
}

function jitterOffset(random, span) {
  return (random() * 2 - 1) * span;
}

function buildFrameGeometry(sourceSize, settings) {
  const maxBaseWidth = 1200;
  const maxBaseHeight = 1200;
  const sourceWidth = Math.max(1, Number(sourceSize?.width) || DEFAULT_FRAME_OUTPUT.width);
  const sourceHeight = Math.max(1, Number(sourceSize?.height) || DEFAULT_FRAME_OUTPUT.height);
  const scale = Math.min(maxBaseWidth / sourceWidth, maxBaseHeight / sourceHeight, 1);
  const baseWidth = Math.max(280, Math.round(sourceWidth * scale));
  const baseHeight = Math.max(280, Math.round(sourceHeight * scale));
  const backgroundBand = backgroundBandPixels(settings.backgroundBand);
  const borderThickness = settings.borderMode === 'none' ? 0 : clamp(settings.border_width, 10, 25, defaultWorkingSettings().border_width);
  const outerWidth = baseWidth + (backgroundBand + borderThickness) * 2;
  const outerHeight = baseHeight + (backgroundBand + borderThickness) * 2;
  const outerX = Math.round((DEFAULT_FRAME_OUTPUT.width - outerWidth) / 2);
  const outerY = Math.round((DEFAULT_FRAME_OUTPUT.height - outerHeight) / 2);
  const borderX = outerX + backgroundBand;
  const borderY = outerY + backgroundBand;
  const borderWidth = outerWidth - backgroundBand * 2;
  const borderHeight = outerHeight - backgroundBand * 2;
  const imageX = borderX + borderThickness;
  const imageY = borderY + borderThickness;
  const imageWidth = borderWidth - borderThickness * 2;
  const imageHeight = borderHeight - borderThickness * 2;
  return {
    backgroundBand,
    borderThickness,
    baseWidth,
    baseHeight,
    outerWidth,
    outerHeight,
    outerX,
    outerY,
    borderX,
    borderY,
    borderWidth,
    borderHeight,
    imageX,
    imageY,
    imageWidth,
    imageHeight
  };
}

function buildPatternMarkup(patternId, width, height, patternColor, density, patternColorSecondary = '#60A5FA') {
  const normalizedDensity = clamp(density, 10, 100, defaultWorkingSettings().patternDensity);
  const spacing = Math.max(14, 62 - normalizedDensity * 0.42);
  const size = Math.max(8, 30 - normalizedDensity * 0.18);
  const half = spacing / 2;
  let shapes = '';
  let patternWidth = spacing;
  let patternHeight = spacing;
  switch (patternId) {
    case 'top-to-bottom-gradient':
      return `<linearGradient id="${patternId}" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="${escapeXml(patternColor)}" /><stop offset="100%" stop-color="${escapeXml(patternColorSecondary)}" /></linearGradient>`;
    case 'side-to-side-gradient':
      return `<linearGradient id="${patternId}" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="${escapeXml(patternColor)}" /><stop offset="100%" stop-color="${escapeXml(patternColorSecondary)}" /></linearGradient>`;
    case 'horizontal-stripes': {
      const stripeHeight = Math.max(8, 34 - normalizedDensity * 0.22);
      patternHeight = stripeHeight * 2;
      patternWidth = Math.max(24, width);
      shapes = `<rect width="${patternWidth}" height="${stripeHeight}" fill="${escapeXml(patternColor)}" />`;
      break;
    }
    case 'vertical-stripes': {
      const stripeWidth = Math.max(8, 34 - normalizedDensity * 0.22);
      patternWidth = stripeWidth * 2;
      patternHeight = Math.max(24, height);
      shapes = `<rect width="${stripeWidth}" height="${patternHeight}" fill="${escapeXml(patternColor)}" />`;
      break;
    }
    case 'diagonal-stripes': {
      const stripeWidth = Math.max(10, 30 - normalizedDensity * 0.16);
      patternWidth = stripeWidth * 4;
      patternHeight = stripeWidth * 4;
      shapes = [
        `<path d="M -${stripeWidth} ${patternHeight} L ${patternWidth} -${stripeWidth}" stroke="${escapeXml(patternColor)}" stroke-width="${stripeWidth}" stroke-linecap="square" />`,
        `<path d="M -${stripeWidth} ${patternHeight * 2} L ${patternWidth * 2} -${stripeWidth}" stroke="${escapeXml(patternColor)}" stroke-width="${stripeWidth}" stroke-linecap="square" />`
      ].join('');
      break;
    }
    case 'cross-lines': {
      const lineGap = Math.max(14, 54 - normalizedDensity * 0.36);
      const lineWidth = Math.max(1, 5 - normalizedDensity * 0.03);
      patternWidth = lineGap;
      patternHeight = lineGap;
      shapes = `<path d="M 0 0 H ${lineGap} M 0 0 V ${lineGap}" stroke="${escapeXml(patternColor)}" stroke-width="${lineWidth}" />`;
      break;
    }
    case 'checkerboard': {
      const tileSize = Math.max(16, 46 - normalizedDensity * 0.22);
      patternWidth = tileSize * 2;
      patternHeight = tileSize * 2;
      shapes = [
        `<rect width="${tileSize}" height="${tileSize}" fill="${escapeXml(patternColor)}" />`,
        `<rect x="${tileSize}" y="${tileSize}" width="${tileSize}" height="${tileSize}" fill="${escapeXml(patternColor)}" />`
      ].join('');
      break;
    }
    case 'lattice': {
      const tile = Math.max(20, 56 - normalizedDensity * 0.26);
      const strokeWidth = Math.max(2, 7 - normalizedDensity * 0.04);
      patternWidth = tile * 2;
      patternHeight = tile * 2;
      shapes = [
        `<path d="M ${tile} 0 L ${patternWidth} ${tile} L ${tile} ${patternHeight} L 0 ${tile} Z" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" />`,
        `<path d="M ${tile} -${tile} L ${patternWidth} 0 L ${tile} ${tile} L 0 0 Z" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" opacity="0.66" />`
      ].join('');
      break;
    }
    case 'hexagons': {
      const size = Math.max(16, 42 - normalizedDensity * 0.18);
      const strokeWidth = Math.max(2, 6 - normalizedDensity * 0.03);
      const hexWidth = size * 1.73;
      const hexHeight = size * 1.5;
      patternWidth = hexWidth;
      patternHeight = hexHeight * 2;
      shapes = [
        `<path d="M ${hexWidth * 0.25} ${hexHeight * 0.5} L ${hexWidth * 0.5} 0 L ${hexWidth} 0 L ${hexWidth * 1.25} ${hexHeight * 0.5} L ${hexWidth} ${hexHeight} L ${hexWidth * 0.5} ${hexHeight} Z" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" transform="scale(0.8) translate(${hexWidth * 0.05} ${hexHeight * 0.1})" />`,
        `<path d="M ${hexWidth * 0.25} ${hexHeight * 1.5} L ${hexWidth * 0.5} ${hexHeight} L ${hexWidth} ${hexHeight} L ${hexWidth * 1.25} ${hexHeight * 1.5} L ${hexWidth} ${hexHeight * 2} L ${hexWidth * 0.5} ${hexHeight * 2} Z" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" transform="scale(0.8) translate(${hexWidth * -0.35} ${hexHeight * -0.2})" />`
      ].join('');
      break;
    }
    case 'chevrons': {
      const step = Math.max(24, 72 - normalizedDensity * 0.34);
      const amplitude = Math.max(10, step * 0.32);
      const strokeWidth = Math.max(3, 8 - normalizedDensity * 0.04);
      patternWidth = step;
      patternHeight = step;
      shapes = `<path d="M 0 0 L ${step / 2} ${amplitude} L ${step} 0" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" />`;
      break;
    }
    case 'sunburst': {
      const radius = Math.max(width, height);
      const spokeCount = Math.max(14, Math.round(normalizedDensity / 3));
      const segments = [];
      for (let spoke = 0; spoke < spokeCount; spoke += 1) {
        const angle = (Math.PI * 2 * spoke) / spokeCount;
        const x2 = width / 2 + Math.cos(angle) * radius;
        const y2 = height / 2 + Math.sin(angle) * radius;
        segments.push(`<line x1="${width / 2}" y1="${height / 2}" x2="${x2}" y2="${y2}" stroke="${escapeXml(patternColor)}" stroke-opacity="${(0.12 + (spoke % 2) * 0.08).toFixed(3)}" stroke-width="${Math.max(14, radius / 16)}" />`);
      }
      patternWidth = width;
      patternHeight = height;
      shapes = segments.join('');
      break;
    }
    case 'concentric-rings': {
      const radiusStep = Math.max(18, 66 - normalizedDensity * 0.3);
      const rings = [];
      for (let radius = radiusStep; radius < Math.max(width, height); radius += radiusStep) {
        const opacity = Math.max(0.12, 0.4 - radius / Math.max(width, height) * 0.25);
        rings.push(`<circle cx="${width / 2}" cy="${height / 2}" r="${radius}" fill="none" stroke="${escapeXml(patternColor)}" stroke-opacity="${opacity.toFixed(3)}" stroke-width="${Math.max(8, 22 - normalizedDensity * 0.12)}" />`);
      }
      patternWidth = width;
      patternHeight = height;
      shapes = rings.join('');
      break;
    }
    case 'speckles': {
      const count = Math.max(90, normalizedDensity * 7);
      const dotSize = Math.max(2, 7 - normalizedDensity * 0.03);
      const dots = [];
      for (let index = 0; index < count; index += 1) {
        const x = (((index * 47) % 1000) / 1000) * width;
        const y = (((index * 91) % 1000) / 1000) * height;
        const radius = dotSize * (0.35 + (((index * 17) % 100) / 100));
        const opacity = 0.18 + ((((index * 13) % 100) / 100) * 0.42);
        dots.push(`<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${radius.toFixed(2)}" fill="${escapeXml(patternColor)}" fill-opacity="${opacity.toFixed(3)}" />`);
      }
      patternWidth = width;
      patternHeight = height;
      shapes = dots.join('');
      break;
    }
    case 'woven-dash': {
      const gap = Math.max(20, 58 - normalizedDensity * 0.34);
      const dash = Math.max(10, 26 - normalizedDensity * 0.12);
      const strokeWidth = Math.max(2, 7 - normalizedDensity * 0.04);
      patternWidth = gap;
      patternHeight = gap;
      shapes = [
        `<line x1="${gap / 2 - dash / 2}" y1="${gap / 2}" x2="${gap / 2 + dash / 2}" y2="${gap / 2}" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" stroke-linecap="round" />`,
        `<line x1="${gap / 2}" y1="${gap / 2 - dash / 2}" x2="${gap / 2}" y2="${gap / 2 + dash / 2}" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" stroke-linecap="round" />`
      ].join('');
      break;
    }
    case 'confetti': {
      const count = Math.max(24, Math.round(normalizedDensity * 0.5));
      const bits = [];
      for (let index = 0; index < count; index += 1) {
        const x = ((index * 37) % 100) / 100 * spacing;
        const y = ((index * 61) % 100) / 100 * spacing;
        const widthBit = Math.max(3, size * (0.18 + ((index % 5) * 0.06)));
        const heightBit = Math.max(6, size * (0.36 + ((index % 3) * 0.08)));
        const rotation = (index * 29) % 180;
        bits.push(`<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${widthBit.toFixed(2)}" height="${heightBit.toFixed(2)}" fill="${escapeXml(patternColor)}" opacity="${(0.32 + ((index % 4) * 0.14)).toFixed(2)}" transform="rotate(${rotation} ${x.toFixed(2)} ${y.toFixed(2)})" rx="${Math.max(1, widthBit * 0.15).toFixed(2)}" />`);
      }
      patternWidth = spacing;
      patternHeight = spacing;
      shapes = bits.join('');
      break;
    }
    case 'zig-zag': {
      const step = Math.max(18, 54 - normalizedDensity * 0.24);
      const amplitude = Math.max(8, step * 0.34);
      const strokeWidth = Math.max(2, 6 - normalizedDensity * 0.03);
      patternWidth = step * 2;
      patternHeight = step;
      shapes = `<path d="M 0 ${step} L ${step * 0.5} ${step - amplitude} L ${step} ${step} L ${step * 1.5} ${step - amplitude} L ${step * 2} ${step}" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" />`;
      break;
    }
    case 'wave-lines': {
      const step = Math.max(20, 64 - normalizedDensity * 0.28);
      const amplitude = Math.max(6, step * 0.22);
      const strokeWidth = Math.max(2, 6 - normalizedDensity * 0.03);
      patternWidth = step * 2;
      patternHeight = step;
      shapes = `<path d="M 0 ${step * 0.5} C ${step * 0.25} ${step * 0.5 - amplitude}, ${step * 0.75} ${step * 0.5 - amplitude}, ${step} ${step * 0.5} C ${step * 1.25} ${step * 0.5 + amplitude}, ${step * 1.75} ${step * 0.5 + amplitude}, ${step * 2} ${step * 0.5}" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" stroke-linecap="round" />`;
      break;
    }
    case 'squares':
      shapes = `<rect x="${half - size / 2}" y="${half - size / 2}" width="${size}" height="${size}" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'grid-dots':
      shapes = [
        `<circle cx="${half}" cy="${half}" r="${size / 2}" fill="${escapeXml(patternColor)}" />`,
        `<circle cx="${patternWidth}" cy="${patternHeight}" r="${size / 3}" fill="${escapeXml(patternColor)}" opacity="0.65" />`
      ].join('');
      break;
    case 'triangles':
      shapes = `<path d="M ${half} ${half - size / 1.1} L ${half - size / 1.1} ${half + size / 1.1} L ${half + size / 1.1} ${half + size / 1.1} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'diamonds':
      shapes = `<path d="M ${half} ${half - size / 1.35} L ${half + size / 1.35} ${half} L ${half} ${half + size / 1.35} L ${half - size / 1.35} ${half} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'plus-signs': {
      const arm = size * 0.26;
      const stem = size * 0.78;
      shapes = [
        `<rect x="${half - arm / 2}" y="${half - stem / 2}" width="${arm}" height="${stem}" fill="${escapeXml(patternColor)}" rx="${Math.max(1, arm * 0.15)}" />`,
        `<rect x="${half - stem / 2}" y="${half - arm / 2}" width="${stem}" height="${arm}" fill="${escapeXml(patternColor)}" rx="${Math.max(1, arm * 0.15)}" />`
      ].join('');
      break;
    }
    case 'hearts':
      shapes = `<path d="M ${half} ${half + size * 0.42} C ${half + size * 0.9} ${half - size * 0.12}, ${half + size * 0.9} ${half - size * 0.92}, ${half} ${half - size * 0.58} C ${half - size * 0.9} ${half - size * 0.92}, ${half - size * 0.9} ${half - size * 0.12}, ${half} ${half + size * 0.42} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'stars':
      shapes = `<path d="M ${half} ${half - size * 0.52} L ${half + size * 0.14} ${half - size * 0.16} L ${half + size * 0.52} ${half - size * 0.16} L ${half + size * 0.22} ${half + size * 0.06} L ${half + size * 0.34} ${half + size * 0.44} L ${half} ${half + size * 0.22} L ${half - size * 0.34} ${half + size * 0.44} L ${half - size * 0.22} ${half + size * 0.06} L ${half - size * 0.52} ${half - size * 0.16} L ${half - size * 0.14} ${half - size * 0.16} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'scallops': {
      const radius = Math.max(8, size * 0.48);
      patternWidth = radius * 3;
      patternHeight = radius * 2;
      shapes = `<path d="M 0 ${radius} C ${radius * 0.25} 0, ${radius * 0.75} 0, ${radius} ${radius} S ${radius * 1.75} ${radius * 2}, ${radius * 2} ${radius} S ${radius * 2.75} 0, ${radius * 3} ${radius}" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${Math.max(2, radius * 0.18)}" stroke-linecap="round" />`;
      break;
    }
    case 'circles':
    default:
      shapes = `<circle cx="${half}" cy="${half}" r="${size / 2}" fill="${escapeXml(patternColor)}" />`;
      break;
  }

  return `<pattern id="${patternId}" patternUnits="userSpaceOnUse" width="${patternWidth}" height="${patternHeight}">${shapes}</pattern>`;
}

module.exports = {
  DEFAULT_FRAME_OUTPUT,
  backgroundBandPixels,
  buildFrameGeometry,
  buildPatternMarkup,
  clamp,
  createSeededRandom,
  escapeXml,
  jitterOffset,
  normalizeHexColor,
  normalizeSelectedPatternNames,
  resolveExecutionPatterns,
  resolveRecipeColors,
  sanitizeFrameSettings
};
