(function attachCalendarView(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteCalendarView = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createCalendarViewApi() {
  function createCalendarView(dependencies) {
    const {
      bindInteractions,
      buildProjectedAssignments,
      calendar,
      categoryById,
      destinationNameForId,
      elements,
      escapeHtml,
      formatRetryTime,
      projectedQueueItemFor,
      queueItemById,
      state,
      visibleSlotsForDate
    } = dependencies;

    function renderSlotSnippet(slot, projectedAssignments = null) {
      const category = categoryById(slot.categoryId);
      const queueItem = queueItemById(slot.assignedQueueItemId) || projectedQueueItemFor(slot.id, projectedAssignments);
      const statusLabel = slot.status === 'retrying'
        ? `Retry ${slot.retryCount || 1}`
        : slot.status === 'failed'
          ? 'Failed'
          : slot.status === 'no-content'
            ? 'No Content'
            : slot.status === 'published'
              ? 'Published'
              : slot.status === 'facebook-scheduled'
                ? 'Scheduled in Facebook'
                : '';
      return `
        <button class="slot-pill ${slot.status} ${slot.id === state.selectedSlotId ? 'is-selected' : ''}" draggable="${['published', 'facebook-scheduled', 'no-content'].includes(slot.status) ? 'false' : 'true'}" data-slot-id="${slot.id}" style="border-left-color:${category?.color || '#2563eb'}">
          <strong class="slot-pill-time">${escapeHtml(calendar.formatTime(slot.scheduledAt))}</strong>
          <div class="slot-pill-category">${escapeHtml(category?.name || slot.categoryId)}</div>
          <div class="muted slot-pill-status">${statusLabel ? `${escapeHtml(statusLabel)}${slot.nextRetryAt ? ` | ${escapeHtml(formatRetryTime(slot.nextRetryAt))}` : ''}` : '&nbsp;'}</div>
          <div class="muted slot-pill-text">${escapeHtml(queueItem?.text?.slice(0, 120) || (slot.status === 'no-content' ? 'No saved post was available for this slot.' : 'Next queued post pending'))}</div>
        </button>
      `;
    }

    function renderMonth() {
      const monthStart = calendar.startOfMonth(state.visibleDate);
      const todayKey = calendar.toDateKey(new Date());
      const projectedAssignments = buildProjectedAssignments();
      elements.rangeTitle.textContent = monthStart.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      if (elements.rangeSubtitle) {
        elements.rangeSubtitle.textContent = 'Month spread';
      }
      const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
        .map((label) => `<div class="calendar-label">${label}</div>`)
        .join('');
      const cells = calendar.buildMonthDates(monthStart)
        .map((date) => {
          const dateKey = calendar.toDateKey(date);
          const slots = visibleSlotsForDate(dateKey);
          return `
            <div class="calendar-day ${date.getMonth() !== monthStart.getMonth() ? 'is-muted' : ''} ${dateKey === state.selectedDate ? 'is-selected' : ''} ${dateKey === todayKey ? 'is-today' : ''}" data-date="${dateKey}">
              <header>
                <strong>${date.getDate()}</strong>
                <span class="muted">${slots.length || ''}</span>
              </header>
              <div class="chip-row">${slots.slice(0, 4).map((slot) => renderSlotSnippet(slot, projectedAssignments)).join('')}</div>
            </div>
          `;
        })
        .join('');
      elements.monthView.innerHTML = `
        <div class="calendar-shell">
          <div class="calendar-meta muted">Month view${state.data.scheduleSlots.length ? ` | ${state.data.scheduleSlots.length} scheduled slot${state.data.scheduleSlots.length === 1 ? '' : 's'}` : ' | No scheduled slots yet'}</div>
          <div class="month-grid">${labels}${cells}</div>
        </div>
      `;
      bindInteractions(elements.monthView, 'month');
    }

    function renderWeek() {
      const weekStart = calendar.startOfWeek(state.visibleDate);
      const weekEnd = calendar.addDays(weekStart, 6);
      const todayKey = calendar.toDateKey(new Date());
      const projectedAssignments = buildProjectedAssignments();
      elements.rangeTitle.textContent = `${calendar.formatShortDate(weekStart)} - ${calendar.formatShortDate(weekEnd)}`;
      if (elements.rangeSubtitle) {
        elements.rangeSubtitle.textContent = 'Week spread';
      }
      const days = Array.from({ length: 7 }, (_, index) => calendar.addDays(weekStart, index));
      const hours = Array.from({ length: 24 }, (_, index) => index);
      const header = [`<div class="week-head"></div>`, ...days.map((day) => {
        const dateKey = calendar.toDateKey(day);
        return `<button class="week-head ${dateKey === state.selectedDate ? 'is-selected' : ''} ${dateKey === todayKey ? 'is-today' : ''}" data-date="${dateKey}">${day.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}</button>`;
      })].join('');
      const rows = hours.map((hour) => {
        const label = `<div class="week-hour">${String(hour).padStart(2, '0')}:00</div>`;
        const cells = days.map((day) => {
          const dateKey = calendar.toDateKey(day);
          const slots = visibleSlotsForDate(dateKey).filter((slot) => new Date(slot.scheduledAt).getHours() === hour);
          return `<div class="week-cell ${dateKey === todayKey ? 'is-today' : ''}" data-date="${dateKey}" data-hour="${hour}">${slots.map((slot) => renderSlotSnippet(slot, projectedAssignments)).join('')}</div>`;
        }).join('');
        return label + cells;
      }).join('');
      elements.weekView.innerHTML = `
        <div class="calendar-shell">
          <div class="calendar-meta muted">Week view${state.data.scheduleSlots.length ? ` | ${state.data.scheduleSlots.length} scheduled slot${state.data.scheduleSlots.length === 1 ? '' : 's'}` : ' | No scheduled slots yet'}</div>
          <div class="week-grid">${header}${rows}</div>
        </div>
      `;
      bindInteractions(elements.weekView, 'week');
    }

    function renderDayDetail() {
      if (!elements.dayDetailList || !state.dayDetailDate) {
        return;
      }
      const detailDate = new Date(`${state.dayDetailDate}T00:00:00`);
      const slots = visibleSlotsForDate(state.dayDetailDate)
        .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
      elements.dayDetailTitle.textContent = detailDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      elements.dayDetailSubtitle.textContent = slots.length
        ? `${slots.length} scheduled slot${slots.length === 1 ? '' : 's'}`
        : 'No scheduled slots for this day.';
      if (!slots.length) {
        elements.dayDetailList.innerHTML = '<div class="card"><div class="muted">Nothing is scheduled for this day yet.</div></div>';
        return;
      }
      const projectedAssignments = buildProjectedAssignments();
      elements.dayDetailList.innerHTML = slots.map((slot) => {
        const category = categoryById(slot.categoryId);
        const queueItem = queueItemById(slot.assignedQueueItemId) || projectedQueueItemFor(slot.id, projectedAssignments);
        return `
          <article class="day-detail-item">
            <div class="section-head">
              <strong>${escapeHtml(calendar.formatTime(slot.scheduledAt))} | ${escapeHtml(category?.name || 'Category')}</strong>
              <span class="badge">${escapeHtml(slot.status || 'scheduled')}</span>
            </div>
            <div class="muted">${escapeHtml(destinationNameForId(slot.pageId) || 'No destination')}</div>
            <div>${escapeHtml(queueItem?.text?.slice(0, 180) || 'No queued post is currently lined up for this slot.')}</div>
          </article>
        `;
      }).join('');
    }

    return {
      renderDayDetail,
      renderMonth,
      renderSlotSnippet,
      renderWeek
    };
  }

  return {
    createCalendarView
  };
});
