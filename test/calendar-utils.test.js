const assert = require('node:assert/strict');
const test = require('node:test');

const calendar = require('../src/calendar-utils');

test('calendar utilities normalize dates without mutating caller values', () => {
  const source = new Date(2024, 0, 17, 15, 34, 12);
  const normalized = calendar.ensureValidDate(source);

  assert.notEqual(normalized, source);
  assert.equal(normalized.getTime(), source.getTime());
  assert.equal(calendar.ensureValidDate('not a date', null), null);
  assert.equal(calendar.toDateKey(source), '2024-01-17');
});

test('calendar utilities use Monday as the start of the week', () => {
  const sunday = new Date(2024, 0, 21, 18, 30);
  const weekStart = calendar.startOfWeek(sunday);

  assert.equal(weekStart.getDay(), 1);
  assert.equal(calendar.toDateKey(weekStart), '2024-01-15');
  assert.equal(weekStart.getHours(), 0);
  assert.equal(weekStart.getMinutes(), 0);
});

test('calendar utilities build a six-week month grid', () => {
  const monthStart = calendar.startOfMonth(new Date(2024, 1, 20, 13, 0));
  const dates = calendar.buildMonthDates(monthStart);

  assert.equal(dates.length, 42);
  assert.equal(calendar.toDateKey(dates[0]), '2024-01-29');
  assert.equal(calendar.toDateKey(dates.at(-1)), '2024-03-10');
});

test('calendar utilities support month, day, and week navigation', () => {
  const source = new Date(2024, 0, 31, 12, 0);

  assert.equal(calendar.toDateKey(calendar.addMonths(source, 1)), '2024-02-01');
  assert.equal(calendar.toDateKey(calendar.addDays(source, 7)), '2024-02-07');
  assert.equal(calendar.toDateKey(calendar.startOfDay(source)), '2024-01-31');
  assert.equal(calendar.startOfDay(source).getHours(), 0);
});
