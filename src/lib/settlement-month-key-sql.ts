import { Prisma } from "@prisma/client";

/** The month settlementMonthPaymentWhere puts a payment in, as SQL; `p` is the "PaymentTransaction" alias. */
export const SETTLEMENT_MONTH_SQL = Prisma.sql`COALESCE(p."settlementMonthKey", to_char(p."occurredAt", 'YYYY-MM'))`;
