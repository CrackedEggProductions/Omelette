const test = require('node:test');
const assert = require('node:assert/strict');

const FrameMakerSettings = require('../modules/frame-maker/frame-maker');

test('frame maker hydrates legacy aliases and restores default patterns', () => {
  const frameMaker = new FrameMakerSettings();
  frameMaker.hydrate({
    patterns: [
      { name: 'dots', label: 'Dots', family: 'shapes', description: 'Legacy pattern', locked: true }
    ],
    selectedPattern: 'dots',
    workingSettings: {
      pattern_mode: 'stripes',
      backgroundBand: -5,
      iconScalePercent: 5,
      iconOpacityPercent: 140,
      borderColor: '#123456',
      backgroundColor: '#ABCDEF',
      patternColor: '#111111',
      patternColorSecondary: '#222222'
    }
  });

  const snapshot = frameMaker.snapshot();
  assert.equal(snapshot.selectedPattern, 'circles');
  assert.equal(snapshot.workingSettings.pattern_mode, 'horizontal-stripes');
  assert.equal(snapshot.workingSettings.backgroundBand, 0);
  assert.equal(snapshot.workingSettings.iconScalePercent, 10);
  assert.equal(snapshot.workingSettings.iconOpacityPercent, 100);
  assert.deepEqual(snapshot.workingSettings.borderColors, ['#123456', '#1E3A8A', '#60A5FA']);
  assert.deepEqual(snapshot.workingSettings.backgroundColors, ['#ABCDEF', '#FFF1C7', '#E8F2FF']);
  assert.deepEqual(snapshot.workingSettings.patternColors, ['#111111', '#222222', '#0F766E']);
  assert.ok(snapshot.patterns.some((pattern) => pattern.name === 'circles'));
  assert.ok(snapshot.patterns.some((pattern) => pattern.name === 'stars'));
});

test('frame maker updates existing profiles case-insensitively', () => {
  const frameMaker = new FrameMakerSettings();
  const first = frameMaker.saveProfile('Weekend Promo', { pattern_mode: 'circles' });
  const second = frameMaker.saveProfile('weekend promo', { pattern_mode: 'chevrons' });

  assert.equal(first.id, second.id);
  assert.equal(frameMaker.listProfiles().length, 1);
  assert.equal(frameMaker.listProfiles()[0].settings.pattern_mode, 'chevrons');
});

test('frame maker normalizes multi-pattern working settings', () => {
  const frameMaker = new FrameMakerSettings();
  frameMaker.hydrate({
    workingSettings: {
      selectedPatternNames: ['dots', 'hearts', 'dots']
    }
  });

  const snapshot = frameMaker.snapshot();
  assert.deepEqual(snapshot.workingSettings.selectedPatternNames, ['circles', 'hearts']);
  assert.equal(snapshot.selectedPattern, 'circles');
});
