const statusCache = new WeakMap();

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function daysUntil(dateString, todayKey) {
  const match = String(dateString || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  if (Number.isNaN(date.getTime())) return null;
  const today = new Date(`${todayKey}T00:00:00`);
  return Math.round((date - today) / 86400000);
}

function safeNumber(value) {
  const number = Number(String(value ?? '').replace(/[^\d.-]/g, ''));
  return Number.isNaN(number) ? 0 : number;
}

export function getServiceStatus(vehicle, logic = 'both', now = new Date()) {
  const todayKey = dateKey(now);
  const key = [
    vehicle.nextMilestone, vehicle.threshold, vehicle.odometer, vehicle.dueDate,
    logic, todayKey
  ].join('|');
  const cached = statusCache.get(vehicle);
  if (cached?.key === key) return cached.status;

  const complete = vehicle.nextMilestone === 'All Complete' || safeNumber(vehicle.threshold) === 0;
  const overviewComplete = String(vehicle.nextMilestone || '').trim().toLowerCase() === 'all complete'
    || (Number(vehicle.threshold) || 0) === 0;
  const parsedDays = daysUntil(vehicle.dueDate, todayKey);
  const days = parsedDays ?? 0;
  const km = safeNumber(vehicle.threshold) - safeNumber(vehicle.odometer);
  const overviewKm = (Number(vehicle.threshold) || 0) - (Number(vehicle.odometer) || 0);
  const overdue = !complete && (logic === 'days' ? days < 0 : logic === 'km' ? km < 0 : days < 0 || km < 0);
  const dueSoon = !complete && !overdue && (
    logic === 'days' ? days >= 0 && days <= 15
      : logic === 'km' ? km >= 0 && km <= 200
        : (days >= 0 && days <= 15) || (km >= 0 && km <= 200)
  );
  const bucket = complete ? 'complete'
    : overdue ? 'overdue'
      : days >= 0 && days <= 15 ? 'due-soon' : 'on-track';
  const overviewOverdue = !overviewComplete && (
    logic === 'days' ? parsedDays !== null && parsedDays < 0
      : logic === 'km' ? overviewKm < 0
        : (parsedDays !== null && parsedDays < 0) || overviewKm < 0
  );
  const overviewDueSoon = !overviewComplete && !overviewOverdue && (
    logic === 'days' ? parsedDays !== null && parsedDays >= 0 && parsedDays <= 15
      : logic === 'km' ? overviewKm >= 0 && overviewKm <= 200
        : (parsedDays !== null && parsedDays >= 0 && parsedDays <= 15) || (overviewKm >= 0 && overviewKm <= 200)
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
