export async function quoteShipment(tracer, tariffs, carrierOrigin, mode) {
  return tracer.span({ name: 'Validate shipment', layer: 'middleware' }, async () => {
    const tariff = await tracer.span(
      {
        name: 'Read parcel tariff',
        layer: 'database',
        kind: 'client',
        attributes: { 'db.system.name': 'sqlite', 'db.operation.name': 'SELECT' },
      },
      () => tariffs.prepare('SELECT cents FROM tariffs WHERE zone = ?').get('local'),
    );
    const response = await tracer.fetch(
      carrierOrigin + '/availability?mode=' + mode,
      {},
      { name: 'GET carrier availability', layer: 'external' },
    );
    if (!response.ok) {
      const fallback = await tracer.span(
        {
          name: 'Read service advisory',
          layer: 'database',
          kind: 'client',
          attributes: { 'db.system.name': 'sqlite', 'db.operation.name': 'SELECT' },
        },
        () => tariffs.prepare('SELECT message FROM advisories WHERE code = ?').get('unavailable'),
      );
      return { status: 503, message: fallback.message };
    }
    const { deliveryDays } = await response.json();
    return {
      status: 200,
      message:
        '$' + (tariff.cents / 100).toFixed(2) + ' · arrives in ' + deliveryDays + ' business days',
    };
  });
}
