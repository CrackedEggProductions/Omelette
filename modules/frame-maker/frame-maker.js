const LEGACY_PATTERN_ALIASES = {
  dots: 'circles',
  stripes: 'horizontal-stripes'
};

const DEFAULT_PATTERNS = [
  { name: 'circles', label: 'Circles', family: 'shapes', description: 'Repeated circular dots across the frame', locked: false },
  { name: 'squares', label: 'Squares', family: 'shapes', description: 'Repeated square tiles across the frame', locked: false },
  { name: 'triangles', label: 'Triangles', family: 'shapes', description: 'Repeated triangle motifs across the frame', locked: false },
  { name: 'diamonds', label: 'Diamonds', family: 'shapes', description: 'Tilted diamond tiles laid out on a grid', locked: false },
  { name: 'horizontal-stripes', label: 'Horizontal Stripes', family: 'lines', description: 'Repeated horizontal stripe bands', locked: false },
  { name: 'vertical-stripes', label: 'Vertical Stripes', family: 'lines', description: 'Repeated vertical stripe bands', locked: false },
  { name: 'diagonal-stripes', label: 'Diagonal Stripes', family: 'lines', description: 'Repeating diagonal stripe bands', locked: false },
  { name: 'cross-lines', label: 'Cross Lines', family: 'lines', description: 'Thin crossing linework across the frame', locked: false },
  { name: 'checkerboard', label: 'Checkerboard', family: 'geometry', description: 'Offset checks for a tiled geometric look', locked: false },
  { name: 'chevrons', label: 'Chevrons', family: 'geometry', description: 'Stacked zig-zag chevrons across the frame', locked: false },
  { name: 'top-to-bottom-gradient', label: 'Top to Bottom Gradient', family: 'gradients', description: 'A vertical gradient blend from the first pattern colour to the second', locked: false },
  { name: 'side-to-side-gradient', label: 'Side to Side Gradient', family: 'gradients', description: 'A horizontal gradient blend from the first pattern colour to the second', locked: false },
  { name: 'sunburst', label: 'Sunburst', family: 'gradients', description: 'Radiating spokes from the centre of the frame', locked: false },
  { name: 'concentric-rings', label: 'Concentric Rings', family: 'gradients', description: 'Soft ring bands moving outward from the centre', locked: false },
  { name: 'speckles', label: 'Speckles', family: 'textures', description: 'Small scattered paint-speckle texture', locked: false },
  { name: 'woven-dash', label: 'Woven Dash', family: 'textures', description: 'Short woven dashes for a fabric-like surface', locked: false },
  { name: 'hearts', label: 'Hearts', family: 'cute', description: 'Small repeated heart motifs', locked: false },
  { name: 'stars', label: 'Stars', family: 'cute', description: 'Tiny repeated star motifs', locked: false }
];

function defaultWorkingSettings() {
  return {
    builderMode: 'basic',
    backgroundBand: 56,
    borderMode: 'custom',
    pattern_mode: 'circles',
    border_width: 24,
    borderColor: '#2F6BFF',
    backgroundColor: '#F6F4EF',
    patternColor: '#1E3A8A',
    patternColorSecondary: '#60A5FA',
    patternDensity: 52,
    profileId: '',
    backgroundAssetId: '',
    frameAssetId: '',
    cornerAssetId: '',
    iconCorner: 'top-right',
    iconPlacement: 'half-overlap',
    iconScalePercent: 34,
    iconOpacityPercent: 100,
    jitterEnabled: false
  };
}

function normalizePatternEntry(entry = {}) {
  const nextName = LEGACY_PATTERN_ALIASES[entry.name] || entry.name || DEFAULT_PATTERNS[0].name;
  const fallback = DEFAULT_PATTERNS.find((pattern) => pattern.name === nextName);
  return {
    name: nextName,
    label: entry.label || fallback?.label || nextName,
    family: entry.family || fallback?.family || 'custom',
    description: entry.description || fallback?.description || '',
    locked: Boolean(entry.locked)
  };
}

function normalizeGraphicEntry(type, entry = {}) {
  return {
    id: entry.id || `${type}-${Date.now()}`,
    name: entry.name || 'Imported graphic',
    path: entry.path || '',
    source: entry.source || 'external',
    uploadedAt: entry.uploadedAt || new Date().toISOString()
  };
}

function normalizeProfileEntry(entry = {}) {
  return {
    id: entry.id || `profile-${Date.now()}`,
    name: entry.name || 'Untitled profile',
    locked: Boolean(entry.locked),
    settings: entry.settings && typeof entry.settings === 'object' ? { ...entry.settings } : {},
    createdAt: entry.createdAt || new Date().toISOString(),
    updatedAt: entry.updatedAt || new Date().toISOString()
  };
}

function normalizeWorkingSettings(settings = {}) {
  return {
    ...defaultWorkingSettings(),
    ...(settings && typeof settings === 'object' ? settings : {}),
    builderMode: settings?.builderMode === 'advanced' ? 'advanced' : 'basic',
    borderMode: settings?.borderMode === 'none' ? 'none' : 'custom',
    backgroundBand: Math.max(0, Number(settings?.backgroundBand) || defaultWorkingSettings().backgroundBand),
    border_width: Math.max(1, Number(settings?.border_width) || defaultWorkingSettings().border_width),
    patternDensity: Math.max(10, Number(settings?.patternDensity) || defaultWorkingSettings().patternDensity),
    iconScalePercent: Math.max(10, Number(settings?.iconScalePercent) || defaultWorkingSettings().iconScalePercent),
    iconOpacityPercent: Math.max(0, Math.min(100, Number(settings?.iconOpacityPercent) || defaultWorkingSettings().iconOpacityPercent)),
    patternColorSecondary: String(settings?.patternColorSecondary || defaultWorkingSettings().patternColorSecondary),
    jitterEnabled: Boolean(settings?.jitterEnabled)
  };
}

class FrameMakerSettings {
  constructor() {
    this.palettes = [];
    this.patterns = DEFAULT_PATTERNS.map((entry) => ({ ...entry }));
    this.backgrounds = [];
    this.frames = [];
    this.cornerIcons = [];
    this.profiles = [];
    this.selectedPalette = null;
    this.selectedPattern = this.patterns[0];
    this.selectedBackgroundId = '';
    this.selectedFrameId = '';
    this.selectedCornerIconId = '';
    this.selectedProfileId = '';
    this.builderMode = 'basic';
    this.workingSettings = defaultWorkingSettings();
  }

  hydrate(state = {}) {
    this.palettes = [];
    this.backgrounds = [];
    this.frames = [];
    this.cornerIcons = [];
    this.profiles = [];

    if (Array.isArray(state.patterns) && state.patterns.length > 0) {
      const savedPatterns = state.patterns.map((entry) => normalizePatternEntry(entry));
      const byName = new Map(savedPatterns.map((entry) => [entry.name, entry]));
      DEFAULT_PATTERNS.forEach((pattern) => {
        if (!byName.has(pattern.name)) {
          byName.set(pattern.name, { ...pattern });
        }
      });
      this.patterns = Array.from(byName.values());
    } else {
      this.patterns = DEFAULT_PATTERNS.map((entry) => ({ ...entry }));
    }

    if (Array.isArray(state.palettes)) {
      this.palettes = state.palettes.map((entry) => ({
        name: entry.name,
        colors: Array.isArray(entry.colors) ? entry.colors.slice() : [],
        locked: Boolean(entry.locked)
      }));
    }

    if (Array.isArray(state.backgrounds)) {
      this.backgrounds = state.backgrounds.map((entry) => normalizeGraphicEntry('background', entry));
    }

    if (Array.isArray(state.frames)) {
      this.frames = state.frames.map((entry) => normalizeGraphicEntry('frame', entry));
    }

    if (Array.isArray(state.cornerIcons)) {
      this.cornerIcons = state.cornerIcons.map((entry) => normalizeGraphicEntry('corner', entry));
    }

    if (Array.isArray(state.profiles)) {
      this.profiles = state.profiles.map((entry) => normalizeProfileEntry(entry));
    }

    if (state.selectedPalette) {
      this.selectedPalette = this.palettes.find((entry) => entry.name === state.selectedPalette) || null;
    }

    if (state.selectedPattern) {
      const selectedName = LEGACY_PATTERN_ALIASES[state.selectedPattern] || state.selectedPattern;
      this.selectedPattern = this.patterns.find((entry) => entry.name === selectedName) || this.patterns[0];
    }

    this.selectedBackgroundId = String(state.selectedBackgroundId || '');
    this.selectedFrameId = String(state.selectedFrameId || '');
    this.selectedCornerIconId = String(state.selectedCornerIconId || '');
    this.selectedProfileId = String(state.selectedProfileId || '');
    this.builderMode = state.builderMode === 'advanced' ? 'advanced' : 'basic';
    this.workingSettings = normalizeWorkingSettings(state.workingSettings || {});
  }

  snapshot() {
    return {
      palettes: this.palettes.map((entry) => ({
        name: entry.name,
        colors: entry.colors.slice(),
        locked: Boolean(entry.locked)
      })),
      patterns: this.patterns.map((entry) => ({
        name: entry.name,
        label: entry.label,
        family: entry.family,
        description: entry.description,
        locked: Boolean(entry.locked)
      })),
      backgrounds: this.backgrounds.map((entry) => ({ ...entry })),
      frames: this.frames.map((entry) => ({ ...entry })),
      cornerIcons: this.cornerIcons.map((entry) => ({ ...entry })),
      profiles: this.profiles.map((entry) => ({
        ...entry,
        settings: { ...entry.settings }
      })),
      selectedPalette: this.selectedPalette?.name || null,
      selectedPattern: this.selectedPattern?.name || this.patterns[0]?.name || null,
      selectedBackgroundId: this.selectedBackgroundId,
      selectedFrameId: this.selectedFrameId,
      selectedCornerIconId: this.selectedCornerIconId,
      selectedProfileId: this.selectedProfileId,
      builderMode: this.builderMode,
      workingSettings: { ...this.workingSettings }
    };
  }

  addPalette(name, colors = []) {
    const palette = { name, colors, locked: false };
    this.palettes.push(palette);
    return palette;
  }

  lockPalette(name) {
    const palette = this.palettes.find((entry) => entry.name === name);
    if (palette) {
      palette.locked = true;
    }
    return palette;
  }

  addPattern(name, description, family = 'custom', label = '') {
    const pattern = normalizePatternEntry({ name, description, family, label, locked: false });
    this.patterns.push(pattern);
    return pattern;
  }

  lockPattern(name) {
    const pattern = this.patterns.find((entry) => entry.name === name);
    if (pattern) {
      pattern.locked = true;
    }
    return pattern;
  }

  setSelectedPalette(name) {
    this.selectedPalette = this.palettes.find((entry) => entry.name === name) || null;
    return this.selectedPalette;
  }

  setSelectedPattern(name) {
    const selectedName = LEGACY_PATTERN_ALIASES[name] || name;
    this.selectedPattern = this.patterns.find((entry) => entry.name === selectedName) || this.selectedPattern;
    return this.selectedPattern;
  }

  importGraphic(type, metadata) {
    const normalized = normalizeGraphicEntry(type, metadata);
    if (type === 'background') {
      this.backgrounds.push(normalized);
      this.selectedBackgroundId = normalized.id;
    } else if (type === 'frame') {
      this.frames.push(normalized);
      this.selectedFrameId = normalized.id;
    } else if (type === 'corner') {
      this.cornerIcons.push(normalized);
      this.selectedCornerIconId = normalized.id;
    }
    return normalized;
  }

  listGraphics(type) {
    if (type === 'frame') {
      return this.frames;
    }
    if (type === 'corner') {
      return this.cornerIcons;
    }
    return this.backgrounds;
  }

  setSelectedGraphic(type, id) {
    const nextId = String(id || '');
    if (type === 'background') {
      this.selectedBackgroundId = nextId;
      return this.backgrounds.find((entry) => entry.id === nextId) || null;
    }
    if (type === 'frame') {
      this.selectedFrameId = nextId;
      return this.frames.find((entry) => entry.id === nextId) || null;
    }
    this.selectedCornerIconId = nextId;
    return this.cornerIcons.find((entry) => entry.id === nextId) || null;
  }

  saveProfile(name, settings = {}) {
    const normalized = normalizeProfileEntry({
      name,
      settings,
      updatedAt: new Date().toISOString()
    });
    const existing = this.profiles.find((entry) => entry.name.toLowerCase() === normalized.name.toLowerCase());
    if (existing) {
      existing.settings = { ...normalized.settings };
      existing.updatedAt = normalized.updatedAt;
      this.selectedProfileId = existing.id;
      return existing;
    }
    this.profiles.push(normalized);
    this.selectedProfileId = normalized.id;
    return normalized;
  }

  listProfiles() {
    return this.profiles;
  }

  setSelectedProfile(id) {
    const nextId = String(id || '');
    this.selectedProfileId = nextId;
    return this.profiles.find((entry) => entry.id === nextId) || null;
  }

  setBuilderMode(mode) {
    this.builderMode = mode === 'advanced' ? 'advanced' : 'basic';
    this.workingSettings.builderMode = this.builderMode;
    return this.builderMode;
  }

  setWorkingSettings(settings = {}) {
    this.workingSettings = normalizeWorkingSettings({
      ...this.workingSettings,
      ...(settings && typeof settings === 'object' ? settings : {})
    });
    this.builderMode = this.workingSettings.builderMode;
    if (this.workingSettings.backgroundAssetId) {
      this.selectedBackgroundId = String(this.workingSettings.backgroundAssetId);
    }
    if (this.workingSettings.frameAssetId) {
      this.selectedFrameId = String(this.workingSettings.frameAssetId);
    }
    if (this.workingSettings.cornerAssetId) {
      this.selectedCornerIconId = String(this.workingSettings.cornerAssetId);
    }
    if (this.workingSettings.profileId) {
      this.selectedProfileId = String(this.workingSettings.profileId);
    }
    return { ...this.workingSettings };
  }

  lockProfile(id) {
    const profile = this.profiles.find((entry) => entry.id === id);
    if (profile) {
      profile.locked = true;
    }
    return profile;
  }
}

module.exports = FrameMakerSettings;
