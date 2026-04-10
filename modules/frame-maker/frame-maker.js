const {
  defaultPatterns,
  defaultWorkingSettings,
  normalizePatternEntry,
  normalizePatternName,
  normalizeWorkingSettings
} = require('./frame-contract');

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

class FrameMakerSettings {
  constructor() {
    this.palettes = [];
    this.patterns = defaultPatterns();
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
      defaultPatterns().forEach((pattern) => {
        if (!byName.has(pattern.name)) {
          byName.set(pattern.name, { ...pattern });
        }
      });
      this.patterns = Array.from(byName.values());
    } else {
      this.patterns = defaultPatterns();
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
      const selectedName = normalizePatternName(state.selectedPattern);
      this.selectedPattern = this.patterns.find((entry) => entry.name === selectedName) || this.patterns[0];
    }

    this.selectedBackgroundId = String(state.selectedBackgroundId || '');
    this.selectedFrameId = String(state.selectedFrameId || '');
    this.selectedCornerIconId = String(state.selectedCornerIconId || '');
    this.selectedProfileId = String(state.selectedProfileId || '');
    this.builderMode = state.builderMode === 'advanced' ? 'advanced' : 'basic';
    this.workingSettings = normalizeWorkingSettings(state.workingSettings || {});
    const primaryPatternName = Array.isArray(state.workingSettings?.selectedPatternNames) && state.workingSettings.selectedPatternNames.length
      ? this.workingSettings.selectedPatternNames[0]
      : '';
    if (primaryPatternName) {
      this.selectedPattern = this.patterns.find((entry) => entry.name === primaryPatternName) || this.selectedPattern;
    }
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
    const selectedName = normalizePatternName(name);
    this.selectedPattern = this.patterns.find((entry) => entry.name === selectedName) || this.selectedPattern;
    this.workingSettings.pattern_mode = this.selectedPattern?.name || this.workingSettings.pattern_mode;
    this.workingSettings.selectedPatternNames = [this.workingSettings.pattern_mode];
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
    const primaryPatternName = Array.isArray(settings?.selectedPatternNames) && settings.selectedPatternNames.length
      ? this.workingSettings.selectedPatternNames?.[0]
      : '';
    if (primaryPatternName) {
      this.selectedPattern = this.patterns.find((entry) => entry.name === primaryPatternName) || this.selectedPattern;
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
