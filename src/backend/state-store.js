const fs = require('fs');
const path = require('path');

const CONFIG_DIR = path.join(__dirname, '..', 'config');
const STATE_FILE = path.join(CONFIG_DIR, 'omlette-state.json');
const BACKUP_DIR = path.join(CONFIG_DIR, 'backups');
let writeChain = Promise.resolve();

function createDefaultRenderer() {
  return {
    settings: {
      graphVersion: 'v22.0',
      systemUserToken: '',
      appId: '',
      appSecret: '',
      redirectUri: 'https://www.facebook.com/connect/login_success.html',
      theme: 'light',
      archive: {
        enabled: false,
        profile: 'basic',
        transferMode: 'copy',
        customDirectory: '',
        autoClearDays: 0,
        lastAutoClearAt: ''
      },
      defaultPageId: '',
      recentEmojis: [],
      pages: []
    },
    categories: [],
    queueItems: [],
    scheduleSlots: []
  };
}

function createDefaultFrameState() {
  return {
    palettes: [],
    patterns: [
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
    ],
    backgrounds: [],
    frames: [],
    cornerIcons: [],
    profiles: [],
    selectedPalette: null,
    selectedPattern: 'circles',
    selectedBackgroundId: '',
    selectedFrameId: '',
    selectedCornerIconId: '',
    selectedProfileId: '',
    builderMode: 'basic',
    workingSettings: {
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
    }
  };
}

function createDefaultCommentState() {
  return {
    fields: [
      {
        id: 1,
        name: 'Launch Comments',
        entries: ['What a launch!', 'Excited for Omlette', 'Cracked Egg vibes only.']
      },
      {
        id: 2,
        name: 'Follow Ups',
        entries: []
      }
    ]
  };
}

async function ensureDirs() {
  await fs.promises.mkdir(CONFIG_DIR, { recursive: true });
  await fs.promises.mkdir(BACKUP_DIR, { recursive: true });
}

async function readStateFile() {
  try {
    const raw = await fs.promises.readFile(STATE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function writeStateFile(payload) {
  await ensureDirs();
  const tempPath = `${STATE_FILE}.tmp`;
  await fs.promises.writeFile(tempPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.promises.rename(tempPath, STATE_FILE);
}

function normalizeFullState(candidate) {
  const rawArchive = candidate?.renderer?.settings?.archive || {};
  const normalizedArchive = {
    ...createDefaultRenderer().settings.archive,
    ...rawArchive
  };
  if (!normalizedArchive.profile) {
    normalizedArchive.profile = rawArchive.directory || rawArchive.mode === 'move' ? 'advanced' : 'basic';
  }
  if (!normalizedArchive.transferMode) {
    normalizedArchive.transferMode = rawArchive.mode === 'move' ? 'move' : 'copy';
  }
  if (!normalizedArchive.customDirectory) {
    normalizedArchive.customDirectory = String(rawArchive.customDirectory || rawArchive.directory || '').trim();
  }
  return {
    renderer: candidate?.renderer && typeof candidate.renderer === 'object'
      ? {
          ...createDefaultRenderer(),
          ...candidate.renderer,
          settings: {
            ...createDefaultRenderer().settings,
            ...(candidate.renderer.settings || {}),
            archive: normalizedArchive
          },
          categories: Array.isArray(candidate.renderer.categories) ? candidate.renderer.categories : [],
          queueItems: Array.isArray(candidate.renderer.queueItems) ? candidate.renderer.queueItems : [],
          scheduleSlots: Array.isArray(candidate.renderer.scheduleSlots) ? candidate.renderer.scheduleSlots : []
        }
      : createDefaultRenderer(),
    frameMaker: candidate?.frameMaker && typeof candidate.frameMaker === 'object'
      ? {
          ...createDefaultFrameState(),
          ...candidate.frameMaker,
          palettes: Array.isArray(candidate.frameMaker.palettes) ? candidate.frameMaker.palettes : [],
          patterns: Array.isArray(candidate.frameMaker.patterns) && candidate.frameMaker.patterns.length
            ? candidate.frameMaker.patterns
            : createDefaultFrameState().patterns,
          backgrounds: Array.isArray(candidate.frameMaker.backgrounds) ? candidate.frameMaker.backgrounds : [],
          frames: Array.isArray(candidate.frameMaker.frames) ? candidate.frameMaker.frames : [],
          cornerIcons: Array.isArray(candidate.frameMaker.cornerIcons) ? candidate.frameMaker.cornerIcons : [],
          profiles: Array.isArray(candidate.frameMaker.profiles) ? candidate.frameMaker.profiles : [],
          workingSettings: candidate.frameMaker.workingSettings && typeof candidate.frameMaker.workingSettings === 'object'
            ? {
                ...createDefaultFrameState().workingSettings,
                ...candidate.frameMaker.workingSettings
              }
            : createDefaultFrameState().workingSettings
        }
      : createDefaultFrameState(),
    commentGenerator: candidate?.commentGenerator && typeof candidate.commentGenerator === 'object'
      ? {
          fields: Array.isArray(candidate.commentGenerator.fields)
            ? candidate.commentGenerator.fields
            : createDefaultCommentState().fields
        }
      : createDefaultCommentState()
  };
}

function enqueueWrite(task) {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
}

async function updateFullState(updater) {
  return enqueueWrite(async () => {
    const current = normalizeFullState(await readStateFile());
    const next = normalizeFullState(await updater(current));
    await writeStateFile(next);
    return next;
  });
}

async function loadFullState() {
  const existingRaw = await readStateFile();
  const existing = normalizeFullState(existingRaw);
  if (!existingRaw) {
    await writeStateFile(existing);
  }
  return existing;
}

async function loadRendererState() {
  const state = await loadFullState();
  return state.renderer;
}

async function saveRendererState(renderer) {
  const state = await updateFullState((current) => ({
    ...current,
    renderer: renderer || createDefaultRenderer()
  }));
  return state.renderer;
}

async function loadFrameMakerState() {
  const state = await loadFullState();
  return state.frameMaker;
}

async function saveFrameMakerState(frameMaker) {
  const state = await updateFullState((current) => ({
    ...current,
    frameMaker: frameMaker || createDefaultFrameState()
  }));
  return state.frameMaker;
}

async function loadCommentState() {
  const state = await loadFullState();
  return state.commentGenerator;
}

async function saveCommentState(commentState) {
  const state = await updateFullState((current) => ({
    ...current,
    commentGenerator: commentState || createDefaultCommentState()
  }));
  return state.commentGenerator;
}

async function exportBackup() {
  await ensureDirs();
  const current = await loadFullState();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(BACKUP_DIR, `omlette-backup-${timestamp}.json`);
  await fs.promises.writeFile(backupPath, JSON.stringify(current, null, 2));
  return { path: backupPath };
}

async function importBackup(backupPath) {
  await ensureDirs();
  let source = backupPath;
  if (!source) {
    const files = await fs.promises.readdir(BACKUP_DIR).catch(() => []);
    const candidates = files.filter((name) => name.endsWith('.json')).sort().reverse();
    if (candidates.length === 0) {
      return { canceled: true, message: 'No backups found.' };
    }
    source = path.join(BACKUP_DIR, candidates[0]);
  }
  const raw = await fs.promises.readFile(source, 'utf8');
  const parsedJson = JSON.parse(raw);
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    throw new Error('Backup file is not valid Omlette state.');
  }
  const hasKnownSection = ['renderer', 'frameMaker', 'commentGenerator'].some((key) => key in parsedJson);
  if (!hasKnownSection) {
    throw new Error('Backup file is missing Omlette state sections.');
  }
  const parsed = normalizeFullState(parsedJson);
  await enqueueWrite(() => writeStateFile(parsed));
  return { path: source };
}

module.exports = {
  loadRendererState,
  saveRendererState,
  loadFrameMakerState,
  saveFrameMakerState,
  loadCommentState,
  saveCommentState,
  exportBackup,
  importBackup
};
