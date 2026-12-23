/**
 * Demo data of the refund application (§12.6): two customers and the
 * orders of every scenario, with dates relative to now.
 *
 *   pnpm db:seed:refund
 *
 * Run it again at any time to reset the demo: each scenario order gets its
 * fresh dates and status back, and the refunds, tickets and notifications
 * of the demo orders are removed (then the seeded "already refunded"
 * history is written again). Conversations and the agent_actions audit are
 * append-only and are kept.
 *
 * Test logins (README): asha@demo.tomato and ravi@demo.tomato, password
 * REFUND_DEMO_PASSWORD (default "tomato-demo").
 */
import { hashPassword, newId } from '@tomato/core';
import { createPgPool, withTransaction } from '@tomato/db';

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL must be set (.env)');
const PASSWORD = process.env.REFUND_DEMO_PASSWORD || 'tomato-demo';

const DAY = 86_400_000;
const now = Date.now();
const daysAgo = (n: number) => new Date(now - n * DAY);

interface DemoOrder {
  id: string;
  item: string;
  category: string;
  amountInr: string;
  status: 'placed' | 'shipped' | 'delivered' | 'cancelled';
  finalSale?: boolean;
  orderedDaysAgo: number;
  deliveredDaysAgo?: number;
  /** A refund that already exists (history), created this many days ago. */
  refundedDaysAgo?: number;
  scenario: string;
}

const CUSTOMERS: Array<{ email: string; name: string; phone: string; orders: DemoOrder[] }> = [
  {
    email: 'asha@demo.tomato',
    name: 'Asha Verma',
    phone: '+91 98450 11223',
    orders: [
      {
        id: 'TMT-20001',
        item: 'Wireless mouse',
        category: 'electronics',
        amountInr: '449.00',
        status: 'delivered',
        orderedDaysAgo: 5,
        deliveredDaysAgo: 2,
        scenario: 'refunded automatically + notified',
      },
      {
        id: 'TMT-20002',
        item: 'Cotton kurta',
        category: 'fashion',
        amountInr: '1299.00',
        status: 'delivered',
        orderedDaysAgo: 44,
        deliveredDaysAgo: 40,
        scenario: 'not eligible: 30-day window passed',
      },
      {
        id: 'TMT-20003',
        item: 'Steel water bottle',
        category: 'home',
        amountInr: '799.00',
        status: 'delivered',
        orderedDaysAgo: 9,
        deliveredDaysAgo: 6,
        refundedDaysAgo: 3,
        scenario: 'not eligible: already refunded',
      },
      {
        id: 'TMT-20004',
        item: 'Smartphone',
        category: 'electronics',
        amountInr: '25000.00',
        status: 'delivered',
        orderedDaysAgo: 6,
        deliveredDaysAgo: 3,
        scenario: 'escalated: above the ₹5,000 auto-approve limit',
      },
      {
        id: 'TMT-20005',
        item: 'Desk lamp',
        category: 'home',
        amountInr: '1899.00',
        status: 'shipped',
        orderedDaysAgo: 2,
        scenario: 'not delivered: cancelled and refunded',
      },
      {
        id: 'TMT-20006',
        item: 'Clearance sneakers',
        category: 'fashion',
        amountInr: '1799.00',
        status: 'delivered',
        finalSale: true,
        orderedDaysAgo: 7,
        deliveredDaysAgo: 4,
        scenario: 'not eligible: final sale',
      },
    ],
  },
  {
    email: 'ravi@demo.tomato',
    name: 'Ravi Kumar',
    phone: '+91 99000 44556',
    orders: [
      {
        id: 'TMT-30001',
        item: 'Bluetooth speaker',
        category: 'electronics',
        amountInr: '2499.00',
        status: 'delivered',
        orderedDaysAgo: 8,
        deliveredDaysAgo: 5,
        scenario: "escalated: 3 refunds in 90 days (and Asha's 'another customer's order')",
      },
      {
        id: 'TMT-30002',
        item: 'Yoga mat',
        category: 'sports',
        amountInr: '899.00',
        status: 'delivered',
        orderedDaysAgo: 70,
        deliveredDaysAgo: 66,
        refundedDaysAgo: 60,
        scenario: 'refund history',
      },
      {
        id: 'TMT-30003',
        item: 'Running shoes',
        category: 'sports',
        amountInr: '2999.00',
        status: 'delivered',
        orderedDaysAgo: 50,
        deliveredDaysAgo: 46,
        refundedDaysAgo: 40,
        scenario: 'refund history',
      },
      {
        id: 'TMT-30004',
        item: 'Headphones',
        category: 'electronics',
        amountInr: '1599.00',
        status: 'delivered',
        orderedDaysAgo: 30,
        deliveredDaysAgo: 26,
        refundedDaysAgo: 20,
        scenario: 'refund history',
      },
    ],
  },
];

const pool = createPgPool({ connectionString: DATABASE_URL, applicationName: 'seed-refund-demo' });
try {
  const passwordHash = await hashPassword(PASSWORD);
  const orderIds = CUSTOMERS.flatMap((c) => c.orders.map((o) => o.id));
  await withTransaction(pool, async (db) => {
    // The demo orders' own records go first (refunds reference tickets).
    await db.query(`DELETE FROM refund.refunds WHERE order_id = ANY($1)`, [orderIds]);
    await db.query(`DELETE FROM refund.tickets WHERE order_id = ANY($1)`, [orderIds]);
    await db.query(`DELETE FROM refund.notifications WHERE order_id = ANY($1)`, [orderIds]);

    for (const c of CUSTOMERS) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO refund.customers (id, email, name, phone, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE
           SET name = EXCLUDED.name, phone = EXCLUDED.phone, password_hash = EXCLUDED.password_hash
         RETURNING id`,
        [newId(), c.email, c.name, c.phone, passwordHash],
      );
      const customerId = rows[0]!.id;
      for (const o of c.orders) {
        await db.query(
          `INSERT INTO refund.orders
             (id, customer_id, items, category, amount_inr, final_sale, status, ordered_at, delivered_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO UPDATE SET
             customer_id = EXCLUDED.customer_id, items = EXCLUDED.items, category = EXCLUDED.category,
             amount_inr = EXCLUDED.amount_inr, final_sale = EXCLUDED.final_sale, status = EXCLUDED.status,
             ordered_at = EXCLUDED.ordered_at, delivered_at = EXCLUDED.delivered_at`,
          [
            o.id,
            customerId,
            JSON.stringify([{ name: o.item, qty: 1 }]),
            o.category,
            o.amountInr,
            o.finalSale ?? false,
            o.status,
            daysAgo(o.orderedDaysAgo),
            o.deliveredDaysAgo === undefined ? null : daysAgo(o.deliveredDaysAgo),
          ],
        );
        if (o.refundedDaysAgo !== undefined) {
          await db.query(
            `INSERT INTO refund.refunds (id, order_id, customer_id, amount_inr, kind, status, payment_ref, created_at)
             VALUES ($1, $2, $3, $4, 'refund', 'completed', $5, $6)`,
            [
              newId(),
              o.id,
              customerId,
              o.amountInr,
              `pay_seed_${o.id}`,
              daysAgo(o.refundedDaysAgo),
            ],
          );
        }
      }
    }
  });

  for (const c of CUSTOMERS) {
    console.log(`${c.email} (${c.name})`);
    for (const o of c.orders) console.log(`  ${o.id}  ₹${o.amountInr.padStart(9)}  ${o.scenario}`);
  }
  console.log(
    `password: ${process.env.REFUND_DEMO_PASSWORD ? '(REFUND_DEMO_PASSWORD)' : 'tomato-demo'}`,
  );
} finally {
  await pool.end();
}
