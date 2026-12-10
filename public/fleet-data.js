const statusCache = new WeakMap();

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function daysUntil(dateString, todayKey) {
  const match = String(dateString || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const [, year, month, day] = match;
  const numericYear = Number(year);
  const numericMonth = Number(month);
  const numericDay = Number(day);
  const date = new Date(numericYear, numericMonth - 1, numericDay);
  if (
    Number.isNaN(date.getTime())
    || date.getFullYear() !== numericYear
    || date.getMonth() !== numericMonth - 1
    || date.getDate() !== numericDay
  ) return null;
  const today = new Date(`${todayKey}T00:00:00`);
  return Math.round((date - today) / 86400000);
}

function finiteNumber(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const cleaned = String(value).replace(/[^\d.-]/g, '');
  if (!cleaned) return null;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : null;
}

export function getServiceStatus(vehicle, logic = 'both', now = new Date()) {
  const todayKey = dateKey(now);
  const key = [
    vehicle.nextMilestone, vehicle.threshold, vehicle.odometer, vehicle.dueDate,
    logic, todayKey
  ].join('|');
  const cached = statusCache.get(vehicle);
  if (cached?.key === key) return cached.status;

  const threshold = finiteNumber(vehicle.threshold);
  const odometer = finiteNumber(vehicle.odometer);
  const complete = vehicle.nextMilestone === 'All Complete' || threshold === 0;
  const overviewComplete = String(vehicle.nextMilestone || '').trim().toLowerCase() === 'all complete'
    || threshold === 0;
  const parsedDays = daysUntil(vehicle.dueDate, todayKey);
  const km = threshold !== null && odometer !== null ? threshold - odometer : null;
  const hasDays = parsedDays !== null;
  const hasKm = km !== null;
  const overdue = !complete && (
    logic === 'days' ? hasDays && parsedDays < 0
      : logic === 'km' ? hasKm && km < 0
        : (hasDays && parsedDays < 0) || (hasKm && km < 0)
  );
  const dueSoon = !complete && !overdue && (
    logic === 'days' ? hasDays && parsedDays >= 0 && parsedDays <= 15
      : logic === 'km' ? hasKm && km >= 0 && km <= 200
        : (hasDays && parsedDays >= 0 && parsedDays <= 15) || (hasKm && km >= 0 && km <= 200)
  );
  const bucket = complete ? 'complete'
    : overdue ? 'overdue'
      : hasDays && parsedDays >= 0 && parsedDays <= 15 ? 'due-soon' : 'on-track';
  const overviewOverdue = !overviewComplete && (
    logic === 'days' ? hasDays && parsedDays < 0
      : logic === 'km' ? hasKm && km < 0
        : (hasDays && parsedDays < 0) || (hasKm && km < 0)
  );
  const overviewDueSoon = !overviewComplete && !overviewOverdue && (
    logic === 'days' ? hasDays && parsedDays >= 0 && parsedDays <= 15
      : logic === 'km' ? hasKm && km >= 0 && km <= 200
        : (hasDays && parsedDays >= 0 && parsedDays <= 15) || (hasKm && km >= 0 && km <= 200)
  );
  const status = {
    complete,
    overdue,
    dueSoon,
    bucket,
    overviewBucket: overviewComplete ? 'complete' : overviewOverdue ? 'overdue' : overviewDueSoon ? 'due-soon' : 'on-track',
    label: complete ? 'Complete' : overdue ? 'Overdue' : dueSoon ? 'Due Soon' : 'On Track'
  };
  statusCache.set(vehicle, { key, status });
  return status;
}

function addIndexValue(index, key, value) {
  if (!key) return;
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
}

function normalizedKey(value) {
  return String(value || '').trim().toUpperCase();
}

export function buildServiceLogIndex(logs) {
  const index = new Map();
  for (const log of logs || []) {
    addIndexValue(index, normalizedKey(log.vehicleId), log);
    addIndexValue(index, normalizedKey(log.vin), log);
    addIndexValue(index, normalizedKey(log.plate), log);
  }
  return index;
}

export function getIndexedServiceLogs(index, vehicleIdOrVin, vin, plate) {
  const keys = new Set([vehicleIdOrVin, vin, plate].map(normalizedKey).filter(Boolean));
  const found = new Set();
  for (const key of keys) {
    for (const log of index.get(key) || []) found.add(log);
  }
  return [...found].sort((a, b) =>
    (new Date(b.completedAt).getTime() || 0) - (new Date(a.completedAt).getTime() || 0)
  );
}

export function buildCalendarEventIndex(vehicles, logs) {
  const index = new Map();
  for (const vehicle of vehicles || []) {
    const date = String(vehicle.dueDate || '').trim().slice(0, 10);
    if (!date || vehicle.fleetStatus === 'Retired') continue;
    let entry = index.get(date);
    if (!entry) {
      entry = { vehicles: [], logs: [] };
      index.set(date, entry);
    }
    entry.vehicles.push(vehicle);
  }
  for (const log of logs || []) {
    const date = String(log.completedAt || '').slice(0, 10);
    if (!date) continue;
    let entry = index.get(date);
    if (!entry) {
      entry = { vehicles: [], logs: [] };
      index.set(date, entry);
    }
    entry.logs.push(log);
  }
  return index;
}

export function filterVehicleRecords(vehicles, { search = '', fields = [], filters = {}, statusFor } = {}) {
  const needle = search.toLowerCase();
  return vehicles.filter(vehicle => {
    const matchesSearch = !needle || fields.some(field =>
      String(vehicle[field]).toLowerCase().includes(needle)
    );
    const matchesFilters = Object.entries(filters).every(([key, value]) =>
      !value || (key === 'pmStatus' ? statusFor?.(vehicle) === value : vehicle[key] === value)
    );
    return matchesSearch && matchesFilters;
  });
}

export function sortVehicleRecords(records, key, direction = 'asc') {
  if (!key) return records;
  const factor = direction === 'asc' ? 1 : -1;
  return [...records].sort((a, b) => {
    let left = a[key];
    let right = b[key];
    if (typeof left === 'string') left = left.toLowerCase();
    if (typeof right === 'string') right = right.toLowerCase();
    if (left < right) return -1 * factor;
    if (left > right) return factor;
    return 0;
  });
}
