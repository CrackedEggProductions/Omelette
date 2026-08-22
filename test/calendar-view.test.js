const assert = require('node:assert/strict');
const test = require('node:test');

const calendar = require('../src/calendar-utils');
const { createCalendarView } = require('../src/calendar-view');

function createElement() {
  return {
    classList: {
      toggles: [],
      toggle(...args) {
        this.toggles.push(args);
      }
    },
    innerHTML: '',
    textContent: ''
  };
}

function createHarness(overrides = {}) {
  const elements = {
    dayDetailList: createElement(),
    dayDetailSubtitle: createElement(),
    dayDetailTitle: createElement(),
    monthView: createElement(),
    rangeSubtitle: createElement(),
    rangeTitle: createElement(),
    weekView: createElement()
  };
  const state = {
    data: { categories: [], scheduleSlots: [] },
    dayDetailDate: '',
    selectedDate: '2024-02-05',
    selectedSlotId: '',
    viewMode: 'month',
    visibleDate: new Date(2024, 1, 5)
  };
  const view = createCalendarView({
    bindInteractions() {},
    buildProjectedAssignments() {
      return {};
    },
    calendar,
    categoryById() {
      return { color: '#123456', name: 'Daily' };
    },
    destinationNameForId() {
      return 'Page One';
    },
    elements,
    escapeHtml(value) {
      return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    },
    formatRetryTime() {
      return 'later';
    },
    projectedQueueItemFor() {
      return null;
    },
    queueItemById() {
      return null;
    },
    state,
    visibleSlotsForDate() {
      return [];
    },
    ...overrides
  });

  return { elements, state, view };
}

test('calendar view escapes slot content and renders status details', () => {
  const { view } = createHarness({
    categoryById() {
      return { color: '#123456', name: '<Daily>' };
    },
    escapeHtml(value) {
      return String(value).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    },
    queueItemById() {
      return { text: '<queued text>' };
    }
  });

  const html = view.renderSlotSnippet({
    categoryId: 'cat-1',
    id: 'slot-1',
    nextRetryAt: '2024-02-05T12:00:00Z',
    retryCount: 2,
    scheduledAt: '2024-02-05T10:15:00Z',
    status: 'retrying'
  });

  assert.match(html, /&lt;Daily&gt;/);
  assert.match(html, /&lt;queued text&gt;/);
  assert.match(html, /Retry 2/);
  assert.match(html, /border-left-color:#123456/);
});

test('calendar view renders month and week grids through the injected binder', () => {
  const boundModes = [];
  const harness = createHarness({
    bindInteractions(_container, mode) {
      boundModes.push(mode);
    }
  });

  harness.view.renderMonth();
  harness.view.renderWeek();

  assert.match(harness.elements.monthView.innerHTML, /month-grid/);
  assert.match(harness.elements.monthView.innerHTML, /calendar-day/);
  assert.match(harness.elements.weekView.innerHTML, /week-grid/);
  assert.match(harness.elements.weekView.innerHTML, /week-cell/);
  assert.deepEqual(boundModes, ['month', 'week']);
});

test('calendar view renders day details and empty days', () => {
  const slots = [{
    categoryId: 'cat-1',
    id: 'slot-1',
    pageId: 'page-1',
    scheduledAt: '2024-02-05T10:15:00',
    status: 'scheduled'
  }];
  const harness = createHarness({
    visibleSlotsForDate(dateKey) {
      return dateKey === '2024-02-05' ? slots : [];
    },
    queueItemById() {
      return { text: 'Queued post' };
    }
  });
  harness.state.dayDetailDate = '2024-02-05';

  harness.view.renderDayDetail();

  assert.match(harness.elements.dayDetailTitle.textContent, /February/);
  assert.equal(harness.elements.dayDetailSubtitle.textContent, '1 scheduled slot');
  assert.match(harness.elements.dayDetailList.innerHTML, /Queued post/);

  harness.state.dayDetailDate = '2024-02-06';
  harness.view.renderDayDetail();

  assert.equal(harness.elements.dayDetailSubtitle.textContent, 'No scheduled slots for this day.');
  assert.match(harness.elements.dayDetailList.innerHTML, /Nothing is scheduled/);
});
