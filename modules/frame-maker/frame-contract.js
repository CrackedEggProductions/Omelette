const LEGACY_PATTERN_ALIASES = Object.freeze({
  dots: 'circles',
  stripes: 'horizontal-stripes'
});

const PATTERN_FAMILY_ORDER = Object.freeze([
  { key: 'shapes', label: 'Shapes' },
  { key: 'lines', label: 'Stripes and lines' },
  { key: 'geometry', label: 'Geometry and tiling' },
  { key: 'gradients', label: 'Gradients' },
  { key: 'textures', label: 'Textures' },
  { key: 'cute', label: 'Cute and crafty motifs' }
]);

const DEFAULT_PATTERNS = Object.freeze([
  { name: 'circles', label: 'Circles', family: 'shapes', description: 'Repeated circular dots across the frame', locked: false },
  { name: 'grid-dots', label: 'Grid Dots', family: 'shapes', description: 'Offset dot rows for a tidier repeated dot field', locked: false },
  { name: 'squares', label: 'Squares', family: 'shapes', description: 'Repeated square tiles across the frame', locked: false },
  { name: 'triangles', label: 'Triangles', family: 'shapes', description: 'Repeated triangle motifs across the frame', locked: false },
  { name: 'diamonds', label: 'Diamonds', family: 'shapes', description: 'Tilted diamond tiles laid out on a grid', locked: false },
  { name: 'plus-signs', label: 'Plus Signs', family: 'shapes', description: 'Compact plus marks repeated on a regular grid', locked: false },
  { name: 'horizontal-stripes', label: 'Horizontal Stripes', family: 'lines', description: 'Repeated horizontal stripe bands', locked: false },
  { name: 'vertical-stripes', label: 'Vertical Stripes', family: 'lines', description: 'Repeated vertical stripe bands', locked: false },
  { name: 'diagonal-stripes', label: 'Diagonal Stripes', family: 'lines', description: 'Repeating diagonal stripe bands', locked: false },
  { name: 'cross-lines', label: 'Cross Lines', family: 'lines', description: 'Thin crossing linework across the frame', locked: false },
  { name: 'zig-zag', label: 'Zig Zag', family: 'lines', description: 'Sawtooth zig-zag bands across the frame', locked: false },
  { name: 'wave-lines', label: 'Wave Lines', family: 'lines', description: 'Repeating sine-wave style ribbons', locked: false },
  { name: 'checkerboard', label: 'Checkerboard', family: 'geometry', description: 'Offset checks for a tiled geometric look', locked: false },
  { name: 'chevrons', label: 'Chevrons', family: 'geometry', description: 'Stacked zig-zag chevrons across the frame', locked: false },
  { name: 'lattice', label: 'Lattice', family: 'geometry', description: 'Diamond lattice outlines for a woven geometric surface', locked: false },
  { name: 'hexagons', label: 'Hexagons', family: 'geometry', description: 'Offset hexagon tiling with repeated outlines', locked: false },
  { name: 'top-to-bottom-gradient', label: 'Top to Bottom Gradient', family: 'gradients', description: 'A vertical gradient blend from the first pattern colour to the second', locked: false },
  { name: 'side-to-side-gradient', label: 'Side to Side Gradient', family: 'gradients', description: 'A horizontal gradient blend from the first pattern colour to the second', locked: false },
  { name: 'sunburst', label: 'Sunburst', family: 'gradients', description: 'Radiating spokes from the centre of the frame', locked: false },
  { name: 'concentric-rings', label: 'Concentric Rings', family: 'gradients', description: 'Soft ring bands moving outward from the centre', locked: false },
  { name: 'speckles', label: 'Speckles', family: 'textures', description: 'Small scattered paint-speckle texture', locked: false },
  { name: 'woven-dash', label: 'Woven Dash', family: 'textures', description: 'Short woven dashes for a fabric-like surface', locked: false },
  { name: 'confetti', label: 'Confetti', family: 'textures', description: 'Small mixed confetti marks scattered across the frame', locked: false },
  { name: 'hearts', label: 'Hearts', family: 'cute', description: 'Small repeated heart motifs', locked: false },
  { name: 'stars', label: 'Stars', family: 'cute', description: 'Tiny repeated star motifs', locked: false },
  { name: 'scallops', label: 'Scallops', family: 'cute', description: 'Overlapping scallop arcs for a playful borderless shell pattern', locked: false }
]);

function clonePattern(pattern) {
  return {
    name: pattern.name,
    label: pattern.label,
    family: pattern.family,
    description: pattern.description,
    locked: Boolean(pattern.locked)
  };
}

function defaultPatterns() {
  return DEFAULT_PATTERNS.map((pattern) => clonePattern(pattern));
}

function defaultPatternFamilies() {
  return PATTERN_FAMILY_ORDER.map((family) => ({ ...family }));
}

function defaultWorkingSettings() {
  return {
    builderMode: 'basic',
    backgroundBand: 48,
    borderMode: 'custom',
    recipeShuffleSeed: '',
    selectedPatternNames: ['circles'],
    pattern_mode: 'circles',
    border_width: 24,
    borderColors: ['#2F6BFF', '#1E3A8A', '#60A5FA'],
    backgroundColors: ['#F6F4EF', '#FFF1C7', '#E8F2FF'],
    patternColors: ['#1E3A8A', '#2F6BFF', '#0F766E'],
    patternDensity: 52,
    profileId: '',
    backgroundAssetId: '',
    frameAssetId: '',
    cornerAssetId: '',
    iconCorner: 'top-right',
    iconPlacement: 'half-overlap',
    iconScalePercent: 34,
    iconOpacityPercent: 100
  };
}

function normalizeRecipeTriplet(value, fallback = []) {
  const defaults = Array.isArray(fallback) ? fallback.slice(0, 3) : [];
  const source = Array.isArray(value) ? value : [];
  const next = [];
  for (let index = 0; index < 3; index += 1) {
    const candidate = String(source[index] || defaults[index] || '').trim();
    next.push(candidate || defaults[index] || '#000000');
  }
  return next;
}

function normalizePatternName(name) {
  return LEGACY_PATTERN_ALIASES[name] || name || DEFAULT_PATTERNS[0].name;
}

function normalizePatternEntry(entry = {}) {
  const nextName = normalizePatternName(entry.name);
  const fallback = DEFAULT_PATTERNS.find((pattern) => pattern.name === nextName);
  return {
    name: nextName,
    label: entry.label || fallback?.label || nextName,
    family: entry.family || fallback?.family || 'custom',
    description: entry.description || fallback?.description || '',
    locked: Boolean(entry.locked)
  };
}

function normalizeWorkingSettings(settings = {}) {
  const defaults = defaultWorkingSettings();
  const backgroundBand = Number(settings?.backgroundBand);
  const borderWidth = Number(settings?.border_width);
  const patternDensity = Number(settings?.patternDensity);
  const iconScalePercent = Number(settings?.iconScalePercent);
  const iconOpacityPercent = Number(settings?.iconOpacityPercent);
  const legacyBorderColors = settings?.borderColors || [settings?.borderColor, defaults.borderColors[1], defaults.borderColors[2]];
  const legacyBackgroundColors = settings?.backgroundColors || [settings?.backgroundColor, defaults.backgroundColors[1], defaults.backgroundColors[2]];
  const legacyPatternColors = settings?.patternColors || [settings?.patternColor, settings?.patternColorSecondary || defaults.patternColors[1], defaults.patternColors[2]];
  const selectedPatternNames = Array.isArray(settings?.selectedPatternNames)
    ? settings.selectedPatternNames
    : Array.isArray(settings?.selectedPatterns)
      ? settings.selectedPatterns
      : [settings?.pattern_mode || settings?.pattern];
  const normalizedSelectedPatternNames = selectedPatternNames
    .map((name) => normalizePatternName(name))
    .filter((name, index, collection) => Boolean(name) && collection.indexOf(name) === index);
  const primaryPattern = normalizedSelectedPatternNames[0] || defaults.pattern_mode;
  return {
    ...defaults,
    ...(settings && typeof settings === 'object' ? settings : {}),
    builderMode: settings?.builderMode === 'advanced' ? 'advanced' : 'basic',
    borderMode: settings?.borderMode === 'none' ? 'none' : 'custom',
    selectedPatternNames: normalizedSelectedPatternNames.length ? normalizedSelectedPatternNames : defaults.selectedPatternNames.slice(),
    pattern_mode: primaryPattern,
    backgroundBand: Number.isFinite(backgroundBand) ? Math.max(0, backgroundBand) : defaults.backgroundBand,
    border_width: Number.isFinite(borderWidth) ? Math.min(25, Math.max(10, borderWidth)) : defaults.border_width,
    patternDensity: Number.isFinite(patternDensity) ? Math.max(10, patternDensity) : defaults.patternDensity,
    iconScalePercent: Number.isFinite(iconScalePercent) ? Math.max(10, iconScalePercent) : defaults.iconScalePercent,
    iconOpacityPercent: Number.isFinite(iconOpacityPercent) ? Math.max(0, Math.min(100, iconOpacityPercent)) : defaults.iconOpacityPercent,
    borderColors: normalizeRecipeTriplet(legacyBorderColors, defaults.borderColors),
    backgroundColors: normalizeRecipeTriplet(legacyBackgroundColors, defaults.backgroundColors),
    patternColors: normalizeRecipeTriplet(legacyPatternColors, defaults.patternColors),
    profileId: String(settings?.profileId || ''),
    backgroundAssetId: String(settings?.backgroundAssetId || ''),
    frameAssetId: String(settings?.frameAssetId || ''),
    cornerAssetId: String(settings?.cornerAssetId || ''),
    iconCorner: String(settings?.iconCorner || defaults.iconCorner),
    iconPlacement: String(settings?.iconPlacement || defaults.iconPlacement)
  };
}

module.exports = {
  DEFAULT_PATTERNS,
  LEGACY_PATTERN_ALIASES,
  PATTERN_FAMILY_ORDER,
  defaultPatternFamilies,
  defaultPatterns,
  defaultWorkingSettings,
  normalizeRecipeTriplet,
  normalizePatternEntry,
  normalizePatternName,
  normalizeWorkingSettings
};
