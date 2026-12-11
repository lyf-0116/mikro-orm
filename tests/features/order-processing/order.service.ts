import {
  ChangeSetType,
  EventSubscriber,
  FlushMode,
  type FlushEventArgs,
  type SqlEntityManager,
} from '@mikro-orm/sqlite';
import { ORDER_LIST_CACHE_KEY, Order, OrderCharge, OrderLine, OrderShipment } from './order.entities.js';

export interface SubmitOrderInput {
  idempotencyKey: string;
  code: string;
  lines: { sku: string; quantity: number }[];
  amount: number;
}

/** Transient (non-mapped) fields used to carry billing input through the single flush. */
interface BillingCarrier {
  idempotencyKey: string;
  chargeAmount: number;
}

/**
 * Bills exactly once per Unit of Work commit.
 *
 * A single `em.flush()` covering the order, its lines, the shipment and the charge still fires
 * `afterFlush` a single time. The bill is derived from the order change sets of that one commit
 * rather than from a per-entity lifecycle hook, so a submission that touches a dozen entities is
 * never billed a dozen times. The persisted `OrderCharge.idempotencyKey` unique constraint is the
 * durable backstop: a retried request reaching the database as a second transaction cannot create
 * a second charge for the same key.
 */
export class BillingSubscriber implements EventSubscriber {

  readonly bills: { idempotencyKey: string; amount: number }[] = [];

  async afterFlush(args: FlushEventArgs): Promise<void> {
    for (const changeSet of args.uow.getChangeSets()) {
      if (changeSet.type !== ChangeSetType.CREATE || !(changeSet.entity instanceof Order)) {
        continue;
      }

      const carrier = changeSet.entity as Order & BillingCarrier;
      this.bills.push({ idempotencyKey: carrier.idempotencyKey, amount: carrier.chargeAmount });
    }
  }

}

/**
 * Drops the named list-page cache entry after every commit that writes data. The result cache is
 * deliberately not auto-invalidated by the ORM, so without this step a list query cached before
 * the write would keep serving stale rows until its TTL expired.
 */
export class CacheInvalidationSubscriber implements EventSubscriber {

  async afterFlush(args: FlushEventArgs): Promise<void> {
    if (args.uow.getChangeSets().length > 0) {
      await args.em.clearCache(ORDER_LIST_CACHE_KEY);
    }
  }

}

export class OrderService {

  constructor(private readonly em: SqlEntityManager) {
  }

  /**
   * Runs one business submission. Each request gets a forked EntityManager with an empty Identity
   * Map, and the whole graph is persisted in one transactional flush:
   *  - the Unit of Work topologically orders inserts (order before its lines), so child rows never
   *    reference a not-yet-existing parent and no foreign-key error is raised;
   *  - the order's `version` column turns a concurrent overwrite into an `OptimisticLockError`;
   *  - `afterFlush` bills once for the commit and invalidates the list cache;
   *  - the forked context goes out of scope at the end, so the Identity Map never accumulates.
   */
  async submit(input: SubmitOrderInput): Promise<Order> {
    const em = this.em.fork({ flushMode: FlushMode.COMMIT });

    // The forked EM is local to this call and simply goes out of scope when this returns: its
    // Identity Map is never merged back into the shared EM, so every request starts from an empty
    // mapping table and nothing accumulates. Calling clear() explicitly is unnecessary and would
    // cancel lazy collections still resolving.
    return em.transactional(async tx => {
      const order = tx.create(Order, { code: input.code }) as Order & BillingCarrier;
      order.idempotencyKey = input.idempotencyKey;
      order.chargeAmount = input.amount;

      for (const line of input.lines) {
        tx.create(OrderLine, { order, sku: line.sku, quantity: line.quantity });
      }

      tx.create(OrderShipment, { order, carrier: 'default-carrier' });
      tx.create(OrderCharge, { order, idempotencyKey: input.idempotencyKey, amount: input.amount });

      // One flush = one transaction = one afterFlush = one bill, regardless of entity count.
      await tx.flush();

      return order;
    });
  }

  /**
   * Modifies an order in the caller's own forked context. The version column is loaded together
   * with the row, so the flush carries the optimistic-lock check and a conflicting concurrent
   * commit fails loudly instead of being overwritten.
   */
  async modify(orderId: number, mutate: (order: Order) => void): Promise<void> {
    const em = this.em.fork();

    await em.transactional(async tx => {
      const order = await tx.findOneOrFail(Order, orderId);
      mutate(order);
      await tx.flush();
    });
  }

  /**
   * List-page query backed by the named result cache. Every write through
   * `CacheInvalidationSubscriber` removes the key, so the next read after a change hits the
   * database instead of returning the pre-change list.
   */
  async listOrders(): Promise<Order[]> {
    const em = this.em.fork();

    return em.find(Order, {}, {
      orderBy: { id: 1 },
      populate: ['lines'],
      cache: [ORDER_LIST_CACHE_KEY, 60_000],
    });
  }

}
