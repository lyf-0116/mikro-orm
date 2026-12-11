import { Collection, OptionalProps, type Ref } from '@mikro-orm/sqlite';
import {
  Entity,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryKey,
  Property,
} from '@mikro-orm/decorators/legacy';

export const ORDER_LIST_CACHE_KEY = 'order-list';

/**
 * Main table. The `version` column is the optimistic-lock token: every flush that updates this row
 * bumps it and puts the previously read value into the UPDATE's WHERE clause, so a concurrent
 * commit that landed first makes the second flush fail with `OptimisticLockError` instead of
 * silently overwriting the earlier change.
 */
@Entity()
export class Order {

  [OptionalProps]?: 'status' | 'version';

  @PrimaryKey({ type: 'number' })
  id!: number;

  @Property({ type: 'string' })
  code!: string;

  @Property({ type: 'string' })
  status: string = 'draft';

  @Property({ version: true, type: 'number' })
  version!: number;

  @OneToMany(() => OrderLine, line => line.order)
  lines = new Collection<OrderLine>(this);

  @OneToOne(() => OrderShipment, undefined, { mappedBy: 'order', nullable: true })
  shipment?: Ref<OrderShipment>;

}

/**
 * Detail (child) table. The many-to-one side owns the foreign key, which is what lets the Unit of
 * Work derive the dependency "line -> order" and topologically order the inserts (parent first).
 */
@Entity()
export class OrderLine {

  @PrimaryKey({ type: 'number' })
  id!: number;

  @ManyToOne(() => Order)
  order!: Ref<Order>;

  @Property({ type: 'string' })
  sku!: string;

  @Property({ type: 'number' })
  quantity: number = 1;

}

@Entity()
export class OrderShipment {

  @PrimaryKey({ type: 'number' })
  id!: number;

  @OneToOne(() => Order)
  order!: Ref<Order>;

  @Property({ type: 'string' })
  carrier!: string;

  @Property({ type: 'string', nullable: true })
  trackingNo?: string;

}

/**
 * Fourth table: charge records. One row per business submission, keyed by the caller-supplied
 * idempotency key with a unique constraint, so retries never bill the same submission twice.
 */
@Entity()
export class OrderCharge {

  @PrimaryKey({ type: 'number' })
  id!: number;

  @Property({ unique: true, type: 'string' })
  idempotencyKey!: string;

  @ManyToOne(() => Order)
  order!: Ref<Order>;

  @Property({ type: 'number' })
  amount!: number;

}
export const orderEntities = [Order, OrderLine, OrderShipment, OrderCharge];
