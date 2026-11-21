(function attachArchiveFileNaming(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteArchiveFileNaming = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createArchiveFileNaming() {
  const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

  function sanitizeFileNameSegment(value, fallback) {
    const sanitized = String(value || '')
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '');
    if (!sanitized || WINDOWS_RESERVED_NAMES.test(sanitized)) {
      return fallback;
    }
    return sanitized;
  }

  function validDateFrom(value) {
    const date = value instanceof Date ? new Date(value) : new Date(String(value || ''));
    return Number.isFinite(date.getTime()) ? date : null;
  }

  function formatArchiveDate(date) {
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0')
    ].join('-');
  }

  function formatArchiveTimeSlot(date) {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(':', '-').toUpperCase();
  }

  function hasScheduledArchiveContext(context = {}) {
    return Boolean(validDateFrom(context.scheduledAt) && String(context.pageName || '').trim());
  }

  function buildScheduledArchiveBaseName(context = {}) {
    const date = validDateFrom(context.scheduledAt);
    if (!date) {
      return '';
    }
    const dateSegment = formatArchiveDate(date);
    const pageSegment = sanitizeFileNameSegment(context.pageName, 'Unknown Page');
    const slotSegment = sanitizeFileNameSegment(context.timeSlot || formatArchiveTimeSlot(date), 'Unscheduled');
    return `${dateSegment} - ${pageSegment} - ${slotSegment}`;
  }

  function buildArchiveFileName(sourcePath, context = {}, options = {}) {
    const pathApi = options.pathApi || (typeof require === 'function' ? require('path') : null);
    if (!pathApi) {
      throw new Error('Archive file naming requires a path API.');
    }
    const extension = pathApi.extname(sourcePath);
    if (hasScheduledArchiveContext(context)) {
      const baseName = buildScheduledArchiveBaseName(context);
      const totalCount = Number(options.totalCount) || 0;
      const index = Number(options.index) || 0;
      const sequence = totalCount > 1 ? ` - ${String(index + 1).padStart(2, '0')}` : '';
      return `${baseName}${sequence}${extension}`;
    }
    const base = pathApi.basename(sourcePath, extension);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return `${base}-${stamp}${extension}`;
  }

  return {
    buildArchiveFileName,
    buildScheduledArchiveBaseName,
    formatArchiveDate,
    formatArchiveTimeSlot,
    hasScheduledArchiveContext,
    sanitizeFileNameSegment
  };
});
