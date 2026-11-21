function parseLocalDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error('localDate must use YYYY-MM-DD.');
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function parseLocalTime(value) {
  const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
  if (!match) throw new Error('localTime must use HH:MM.');
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error('localTime is outside the valid clock range.');
  return { hour, minute };
}

function calendarDate(parts) {
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
}

function dateText(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function zonedParts(timestamp, timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  });
  const values = Object.fromEntries(
    formatter.formatToParts(timestamp)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)])
  );
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    second: values.second
  };
}

function localToUtc(localDate, localTime, timezone) {
  const date = parseLocalDate(localDate);
  const time = parseLocalTime(localTime);
  const desired = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute, 0);
  let candidate = desired;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const observed = zonedParts(new Date(candidate), timezone);
    const observedAsUtc = Date.UTC(
      observed.year, observed.month - 1, observed.day,
      observed.hour, observed.minute, observed.second
    );
    const correction = desired - observedAsUtc;
    candidate += correction;
    if (correction === 0) break;
  }
  const result = new Date(candidate);
  const observed = zonedParts(result, timezone);
  const valid = observed.year === date.year && observed.month === date.month && observed.day === date.day &&
    observed.hour === time.hour && observed.minute === time.minute;
  if (!valid) throw new Error(`Local recurrence ${localDate} ${localTime} does not exist in ${timezone}.`);
  return result.toISOString();
}

export function nextRecurrence({ afterLocalDate, localTime, timezone, recurrenceWeekdays } = {}) {
  const weekdays = new Set((Array.isArray(recurrenceWeekdays) ? recurrenceWeekdays : [])
    .map(Number)
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6));
  if (!weekdays.size) throw new Error('At least one recurrence weekday is required.');
  const start = calendarDate(parseLocalDate(afterLocalDate));
  for (let offset = 1; offset <= 14; offset += 1) {
    const candidate = new Date(start.getTime() + offset * 24 * 60 * 60_000);
    if (!weekdays.has(candidate.getUTCDay())) continue;
    const localDate = dateText(candidate);
    return {
      localDate,
      scheduledAtUtc: localToUtc(localDate, localTime, timezone)
    };
  }
  throw new Error('No recurrence was found within the next two weeks.');
}
