(function attachCalendarUtils(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteCalendarUtils = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createCalendarUtils() {
  function ensureValidDate(candidate, fallback = new Date()) {
    if (candidate instanceof Date && Number.isFinite(candidate.getTime())) {
      return new Date(candidate);
    }
    const parsed = new Date(candidate);
    if (Number.isFinite(parsed.getTime())) {
      return parsed;
    }
    if (fallback == null) {
      return null;
    }
    return new Date(fallback);
  }

  function startOfMonth(date) {
    const safeDate = ensureValidDate(date);
    return new Date(safeDate.getFullYear(), safeDate.getMonth(), 1);
  }

  function startOfWeek(date) {
    const next = ensureValidDate(date);
    const offset = (next.getDay() + 6) % 7;
    next.setHours(0, 0, 0, 0);
    next.setDate(next.getDate() - offset);
    return next;
  }

  function addMonths(date, count) {
    const safeDate = ensureValidDate(date);
    return new Date(safeDate.getFullYear(), safeDate.getMonth() + count, 1);
  }

  function addDays(date, count) {
    const next = ensureValidDate(date);
    next.setDate(next.getDate() + count);
    return next;
  }

  function startOfDay(date) {
    const next = ensureValidDate(date);
    next.setHours(0, 0, 0, 0);
    return next;
  }

  function toDateKey(date) {
    const safeDate = ensureValidDate(date);
    return [
      safeDate.getFullYear(),
      String(safeDate.getMonth() + 1).padStart(2, '0'),
      String(safeDate.getDate()).padStart(2, '0')
    ].join('-');
  }

  function buildMonthDates(monthStart) {
    const first = startOfWeek(monthStart);
    return Array.from({ length: 42 }, (_, index) => addDays(first, index));
  }

  function formatTime(value) {
    return new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function formatShortDate(date) {
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  return {
    addDays,
    addMonths,
    buildMonthDates,
    ensureValidDate,
    formatShortDate,
    formatTime,
    startOfDay,
    startOfMonth,
    startOfWeek,
    toDateKey
  };
});
