import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCalendarEventIndex,
  buildServiceLogIndex,
  filterVehicleRecords,
  getIndexedServiceLogs,
  getServiceStatus,
  sortVehicleRecords
} from '../public/fleet-data.js';

const today = new Date(2026, 0, 1);

test('service status is cached and invalidated when its inputs change', () => {
  const vehicle = {
    nextMilestone: '1st Service',
    threshold: 1000,
    odometer: 900,
    dueDate: '2026-01-10'
  };
  const first = getServiceStatus(vehicle, 'both', today);
  assert.equal(first.dueSoon, true);
  assert.strictEqual(getServiceStatus(vehicle, 'both', today), first);

  vehicle.odometer = 1100;
  const overdue = getServiceStatus(vehicle, 'both', today);
  assert.notStrictEqual(overdue, first);
  assert.equal(overdue.overdue, true);
  assert.equal(getServiceStatus(vehicle, 'km', today).overdue, true);

  const mileageSoon = getServiceStatus({
    nextMilestone: '1st Service',
    threshold: 1000,
    odometer: 900,
    dueDate: '2026-03-01'
  }, 'km', today);
  assert.equal(mileageSoon.dueSoon, true);
  assert.equal(mileageSoon.bucket, 'on-track');
  assert.equal(mileageSoon.overviewBucket, 'due-soon');

  const missingDate = getServiceStatus({
    nextMilestone: '1st Service',
    threshold: 1000,
    odometer: 500,
    dueDate: ''
  }, 'days', today);
  assert.equal(missingDate.dueSoon, false);
  assert.equal(missingDate.bucket, 'on-track');
  assert.equal(missingDate.overviewBucket, 'on-track');

  const invalidData = getServiceStatus({
    nextMilestone: '1st Service',
    threshold: 'not available',
    odometer: '',
    dueDate: '2026-02-31'
  }, 'both', today);
  assert.equal(invalidData.complete, false);
  assert.equal(invalidData.overdue, false);
  assert.equal(invalidData.dueSoon, false);
  assert.equal(invalidData.bucket, 'on-track');
  assert.equal(invalidData.overviewBucket, 'on-track');
});

test('vehicle filtering and sorting preserve exact filters and search matches', () => {
  const vehicles = [
    { id: 'a', model: 'R280', customer: 'North Depot', status: 'Due Soon' },
    { id: 'b', model: 'D400', customer: 'South Depot', status: 'Overdue' },
    { id: 'c', model: 'D400', customer: 'North Depot', status: 'On Track' }
  ];
  const filtered = filterVehicleRecords(vehicles, {
    search: 'north',
    fields: ['model', 'customer'],
    filters: { model: 'D400', pmStatus: 'On Track' },
    statusFor: vehicle => vehicle.status
  });
  assert.deepEqual(filtered.map(vehicle => vehicle.id), ['c']);
  assert.deepEqual(
    sortVehicleRecords(vehicles, 'model', 'asc').map(vehicle => vehicle.id),
    ['b', 'c', 'a']
  );
  assert.deepEqual(
    sortVehicleRecords(vehicles, 'model', 'desc').map(vehicle => vehicle.id),
    ['a', 'b', 'c']
  );
});

test('service log index matches identifiers without returning duplicate records', () => {
  const shared = { vehicleId: 'v-1', vin: 'abc123', plate: 'xy1234', completedAt: '2026-01-02' };
  const older = { vehicleId: 'v-1', completedAt: '2025-12-01' };
  const index = buildServiceLogIndex([shared, older]);
  assert.deepEqual(getIndexedServiceLogs(index, 'v-1', 'ABC123', 'XY1234'), [shared, older]);
});

test('calendar index groups active vehicles and completed logs by date', () => {
  const due = { id: 'v-1', dueDate: '2026-02-14', fleetStatus: 'Active' };
  const retired = { id: 'v-2', dueDate: '2026-02-14', fleetStatus: 'Retired' };
  const log = { vehicleId: 'v-1', completedAt: '2026-02-14T09:30:00Z' };
  const index = buildCalendarEventIndex([due, retired], [log]);

  assert.deepEqual(index.get('2026-02-14').vehicles, [due]);
  assert.deepEqual(index.get('2026-02-14').logs, [log]);
  assert.equal(index.has('2026-02-15'), false);
});
