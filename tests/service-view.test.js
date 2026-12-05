import test from 'node:test';
import assert from 'node:assert/strict';

test('service queue reads vehicles from its initialized dependencies', async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = {
    FleetUtils: {
      getServiceBucket: vehicle => vehicle.bucket,
      isOverdue: vehicle => vehicle.bucket === 'overdue',
      daysUntil: () => 0
    }
  };
  globalThis.document = { querySelector: () => null };

  try {
    await import('../public/service.js');
    const vehicles = [
      { id: 'later', currentPmsTicket: 'NRD-2', bucket: 'overdue', fleetStatus: 'Active' },
      { id: 'retired', currentPmsTicket: 'NRD-0', bucket: 'overdue', fleetStatus: 'Retired' },
      { id: 'first', currentPmsTicket: 'NRD-1', bucket: 'due-soon', fleetStatus: 'Active' }
    ];

    window.ServiceView.init({ getVehicles: () => vehicles });

    assert.deepEqual(
      window.ServiceView.getFilteredQueue().map(vehicle => vehicle.id),
      ['first', 'later']
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
