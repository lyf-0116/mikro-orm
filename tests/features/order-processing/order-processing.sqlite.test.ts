import { MikroORM, OptimisticLockError, type SqlEntityManager } from '@mikro-orm/sqlite';
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy';
import { mockLogger } from '../../helpers.js';
import { orderEntities, Order, OrderCharge, OrderLine } from './order.entities.js';
import { BillingSubscriber, CacheInvalidationSubscriber, OrderService } from './order.service.js';

describe('order processing (one request, many entities across four tables)', () => {
  let orm: MikroORM;
  let em: SqlEntityManager;
  let billing: BillingSubscriber;
  let service: OrderService;

  // A fresh in-memory database per test keeps the persistence contexts fully isolated and avoids
  // an earlier test's uninitialized lazy collections being touched during a shared schema reset.
  beforeEach(async () => {
    billing = new BillingSubscriber();
    orm = await MikroORM.init({
      entities: orderEntities,
      dbName: ':memory:',
      metadataProvider: ReflectMetadataProvider,
      subscribers: [billing, new CacheInvalidationSubscriber()],
    });
    await orm.schema.refresh();
    em = orm.em;
    service = new OrderService(em);
  });

  afterEach(() => orm.close(true));

  test('parent rows are inserted before the child rows that reference them (no FK error)', async () => {
    const mock = mockLogger(orm, ['query', 'query-params']);

    const order = await service.submit({
      idempotencyKey: 'req-1',
      code: 'SO-0001',
      lines: [
        { sku: 'SKU-A', quantity: 2 },
        { sku: 'SKU-B', quantity: 1 },
        { sku: 'SKU-C', quantity: 5 },
      ],
      amount: 4200,
    });

    const queries = mock.mock.calls.map((call: unknown[]) => String(call[0]));
    const firstInsert = queries.findIndex(sql => sql.includes('insert into `order`'));
    const lineInsert = queries.findIndex(sql => sql.includes('insert into `order_line`'));
    const shipmentInsert = queries.findIndex(sql => sql.includes('insert into `order_shipment`'));
    const chargeInsert = queries.findIndex(sql => sql.includes('insert into `order_charge`'));

    // child tables hit the database only after their parent row exists, so the FK never dangles
    expect(firstInsert).toBeGreaterThanOrEqual(0);
    expect(lineInsert).toBeGreaterThan(firstInsert);
    expect(shipmentInsert).toBeGreaterThan(firstInsert);
    expect(chargeInsert).toBeGreaterThan(firstInsert);

    const stored = await em.fork().findOneOrFail(Order, order.id, { populate: ['lines'] });
    expect(stored.lines).toHaveLength(3);
  });

  test('a concurrent commit on the same order is detected, not silently overwritten', async () => {
    const order = await service.submit({
      idempotencyKey: 'req-2',
      code: 'SO-0002',
      lines: [{ sku: 'SKU-A', quantity: 1 }],
      amount: 100,
    });

    // two independent requests load the same row version through their own forked contexts
    const requestA = em.fork();
    const requestB = em.fork();
    const orderA = await requestA.findOneOrFail(Order, order.id);
    const orderB = await requestB.findOneOrFail(Order, order.id);

    orderA.status = 'approved';
    await requestA.flush();

    orderB.status = 'cancelled';
    await expect(requestB.flush()).rejects.toBeInstanceOf(OptimisticLockError);

    // the first request's change survives intact; nothing was clobbered
    const fresh = await em.fork().findOneOrFail(Order, order.id, { refresh: true });
    expect(fresh.status).toBe('approved');
    expect(fresh.version).toBe(2);
  });

  test('the Identity Map serves the managed instance and clear() forces a database reload', async () => {
    const created = await service.submit({
      idempotencyKey: 'req-3',
      code: 'SO-0003',
      lines: [{ sku: 'SKU-A', quantity: 1 }],
      amount: 50,
    });

    const request = em.fork();
    const order = await request.findOneOrFail(Order, created.id);

    // a second read in the same context resolves the Identity Map: the same instance is returned
    // and an in-memory mutation is visible immediately, with no database round trip
    order.status = 'pending';
    const sameInstance = await request.findOneOrFail(Order, created.id);
    expect(sameInstance === order).toBe(true);
    expect(sameInstance.status).toBe('pending');

    // clearing the Identity Map forces the next read to reload from the database
    request.clear();
    const reloaded = await request.findOneOrFail(Order, created.id);
    expect(reloaded === order).toBe(false);
    expect(reloaded.status).toBe('draft');
  });

  test('the named list-page cache is invalidated as soon as data changes', async () => {
    await service.submit({
      idempotencyKey: 'req-4',
      code: 'SO-0004',
      lines: [{ sku: 'SKU-A', quantity: 1 }],
      amount: 100,
    });

    const mock = mockLogger(orm, ['query']);

    const first = await service.listOrders();
    expect(first).toHaveLength(1);
    const queriesAfterFirstRead = mock.mock.calls.length;

    // the second identical read is a cache hit and fires no query
    const cached = await service.listOrders();
    expect(cached).toHaveLength(1);
    expect(mock.mock.calls.length).toBe(queriesAfterFirstRead);

    // a write drops the named cache key
    await service.modify(first[0].id, order => {
      order.status = 'shipped';
    });

    const afterWrite = await service.listOrders();
    expect(mock.mock.calls.length).toBeGreaterThan(queriesAfterFirstRead);
    expect(afterWrite[0].status).toBe('shipped');
  });

  test('one submission of many entities is billed exactly once', async () => {
    await service.submit({
      idempotencyKey: 'req-5',
      code: 'SO-0005',
      lines: [
        { sku: 'SKU-A', quantity: 2 },
        { sku: 'SKU-B', quantity: 1 },
        { sku: 'SKU-C', quantity: 5 },
      ],
      amount: 4200,
    });

    // one commit across all four tables produces a single afterFlush, hence a single bill
    expect(billing.bills).toEqual([{ idempotencyKey: 'req-5', amount: 4200 }]);

    // the durable charge row exists exactly once
    const charges = await em.fork().find(OrderCharge, {});
    expect(charges).toHaveLength(1);
    expect(charges[0].idempotencyKey).toBe('req-5');
  });

  test('a retried submission with the same idempotency key cannot be billed twice', async () => {
    const input = {
      idempotencyKey: 'req-6',
      code: 'SO-0006',
      lines: [{ sku: 'SKU-A', quantity: 1 }],
      amount: 99,
    };

    await service.submit(input);
    await expect(service.submit(input)).rejects.toThrow();

    expect(billing.bills).toEqual([{ idempotencyKey: 'req-6', amount: 99 }]);
    expect(await em.fork().count(OrderCharge, { idempotencyKey: 'req-6' })).toBe(1);
    expect(await em.fork().count(OrderLine, {})).toBe(1);
  });

  test('the request-scoped Identity Map is released when the request finishes', async () => {
    const order = await service.submit({
      idempotencyKey: 'req-7',
      code: 'SO-0007',
      lines: [{ sku: 'SKU-A', quantity: 1 }],
      amount: 10,
    });

    // every request runs on a fork that goes out of scope when the call returns; its entities are
    // never merged back into the shared EM, whose Identity Map stays empty request after request
    expect(em.getUnitOfWork().getIdentityMap().getStore(em.getMetadata().get(Order)).size).toBe(0);
    expect(em.getUnitOfWork().getIdentityMap().getStore(em.getMetadata().get(OrderLine)).size).toBe(0);

    await service.modify(order.id, entity => {
      entity.status = 'done';
    });
    expect(em.getUnitOfWork().getIdentityMap().getStore(em.getMetadata().get(Order)).size).toBe(0);
  });
});
