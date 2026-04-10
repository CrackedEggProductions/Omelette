const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_FRAME_OUTPUT,
  buildFrameGeometry,
  buildPatternMarkup,
  resolveExecutionPatterns,
  resolveRecipeColors,
  sanitizeFrameSettings
} = require('../modules/frame-maker/frame-render');

test('frame render sanitizes settings into safe ranges', () => {
  const sanitized = sanitizeFrameSettings({
    pattern: 'stripes',
    backgroundBand: -15,
    border_width: 999,
    patternDensity: 500,
    iconScalePercent: 0,
    iconOpacityPercent: -10
  });

  assert.equal(sanitized.pattern_mode, 'horizontal-stripes');
  assert.equal(sanitized.backgroundBand, 0);
  assert.equal(sanitized.border_width, 25);
  assert.equal(sanitized.patternDensity, 100);
  assert.equal(sanitized.iconScalePercent, 10);
  assert.equal(sanitized.iconOpacityPercent, 0);
  assert.deepEqual(sanitized.selectedPatternNames, ['horizontal-stripes']);
  assert.equal(sanitized.borderColors.length, 3);
  assert.equal(sanitized.backgroundColors.length, 3);
  assert.equal(sanitized.patternColors.length, 3);
});

test('frame render geometry keeps the image centered inside the fixed output canvas', () => {
  const geometry = buildFrameGeometry({ width: 2000, height: 1000 }, sanitizeFrameSettings({
    backgroundBand: 56,
    border_width: 24
  }));

  assert.ok(Math.abs((geometry.outerX + geometry.outerWidth / 2) - (DEFAULT_FRAME_OUTPUT.width / 2)) <= 1);
  assert.ok(Math.abs((geometry.outerY + geometry.outerHeight / 2) - (DEFAULT_FRAME_OUTPUT.height / 2)) <= 1);
  assert.ok(geometry.imageWidth < geometry.outerWidth);
  assert.ok(geometry.imageHeight < geometry.outerHeight);
});

test('frame render pattern markup covers both gradients and tiled patterns', () => {
  const gradient = buildPatternMarkup('top-to-bottom-gradient', 1600, 1045, '#112233', 52, '#abcdef');
  const tiled = buildPatternMarkup('circles', 1600, 1045, '#112233', 52, '#abcdef');

  assert.match(gradient, /linearGradient/);
  assert.match(gradient, /#abcdef/);
  assert.match(tiled, /<pattern/);
  assert.match(tiled, /<circle/);
});

test('frame render resolves non-repeating recipe colors by linked slot index', () => {
  const resolved = resolveRecipeColors({
    pattern_mode: 'circles',
    borderColors: ['#111111', '#222222', '#333333'],
    backgroundColors: ['#AAAAAA', '#BBBBBB', '#CCCCCC'],
    patternColors: ['#DDDDDD', '#EEEEEE', '#FFFFFF']
  }, 'recipe-seed');

  const slotMap = {
    '#111111': 0,
    '#222222': 1,
    '#333333': 2
  };
  const borderIndex = slotMap[resolved.borderColor];
  const backgroundIndex = {
    '#AAAAAA': 0,
    '#BBBBBB': 1,
    '#CCCCCC': 2
  }[resolved.backgroundColor];
  const patternIndex = {
    '#DDDDDD': 0,
    '#EEEEEE': 1,
    '#FFFFFF': 2
  }[resolved.patternColor];

  assert.notEqual(borderIndex, backgroundIndex);
  assert.notEqual(borderIndex, patternIndex);
  assert.notEqual(backgroundIndex, patternIndex);
});

test('frame render uses the provided shuffle seed consistently', () => {
  const settings = {
    pattern_mode: 'circles',
    borderColors: ['#111111', '#222222', '#333333'],
    backgroundColors: ['#111111', '#222222', '#333333'],
    patternColors: ['#111111', '#222222', '#333333']
  };

  const first = resolveRecipeColors(settings, 'shuffle-a');
  const second = resolveRecipeColors(settings, 'shuffle-a');
  const third = resolveRecipeColors(settings, 'shuffle-d');

  assert.deepEqual(first, second);
  assert.notDeepEqual(first, third);
});

test('frame render resolves one execution pattern from the selected pattern list', () => {
  const settings = {
    pattern_mode: 'circles',
    selectedPatternNames: ['circles', 'hearts', 'stars']
  };

  const resolved = resolveExecutionPatterns(settings, 'seed-a');
  assert.equal(resolved.length, 1);
  assert.ok(settings.selectedPatternNames.includes(resolved[0]));
});
