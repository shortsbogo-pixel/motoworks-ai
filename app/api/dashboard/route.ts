import { env } from 'cloudflare:workers';
import {
  errorResponse,
  getAllowedShops,
  ORGANIZATION_ID,
  requirePermission,
  SHOP_NAMES,
  type MotoworksEnv,
} from '@/lib/server/motoworks';

export const dynamic = 'force-dynamic';

type PaymentBreakdown = {
  card: number;
  cash: number;
  transfer: number;
  rentalBilling: number;
  other: number;
};

function emptyPaymentBreakdown(): PaymentBreakdown {
  return { card: 0, cash: 0, transfer: 0, rentalBilling: 0, other: 0 };
}

export async function GET(request: Request) {
  const runtime = env as unknown as MotoworksEnv;
  try {
    const user = await requirePermission(request, runtime, 'view');
    const allowedShops = getAllowedShops(user, 'view');

    if (allowedShops.length === 0) {
      return Response.json({
        totalOrders: 0,
        totalRevenue: 0,
        pendingReviewCount: 0,
        rentalOutstanding: 0,
        paymentBreakdown: emptyPaymentBreakdown(),
        exportableOrders: 0,
        shops: [],
      });
    }

    const shopPlaceholders = allowedShops.map(() => '?').join(',');

    // 승인된 전체 정비 및 매출
    const totals = await runtime.DB.prepare(
      `SELECT COUNT(id) AS total_orders, COALESCE(SUM(total_amount), 0) AS total_revenue
         FROM service_orders
        WHERE organization_id = ? AND status = 'approved' AND shop_id IN (${shopPlaceholders})`,
    )
      .bind(ORGANIZATION_ID, ...allowedShops)
      .first<{ total_orders: number; total_revenue: number }>();

    // 지점별 승인 건수 및 매출
    const shopRows = await runtime.DB.prepare(
      `SELECT s.id, s.name,
              COUNT(so.id) AS order_count,
              COALESCE(SUM(so.total_amount), 0) AS revenue
         FROM shops s
         LEFT JOIN service_orders so ON so.shop_id = s.id AND so.status = 'approved'
        WHERE s.organization_id = ? AND s.id IN (${shopPlaceholders})
        GROUP BY s.id, s.name`,
    )
      .bind(ORGANIZATION_ID, ...allowedShops)
      .all<{
        id: string;
        name: string;
        order_count: number;
        revenue: number;
      }>();

    // 검수 대기 건수
    const pendingCount = await runtime.DB.prepare(
      `SELECT COUNT(rt.id) AS pending_count
         FROM review_tasks rt
        WHERE rt.organization_id = ? AND rt.status = 'pending' AND rt.shop_id IN (${shopPlaceholders})`,
    )
      .bind(ORGANIZATION_ID, ...allowedShops)
      .first<{ pending_count: number }>();

    // 렌트/리스 미수금 합계
    const rentalReceivables = await runtime.DB.prepare(
      `SELECT COALESCE(SUM(outstanding_amount), 0) AS total_due
         FROM receivables
        WHERE organization_id = ? AND shop_id IN (${shopPlaceholders})`,
    )
      .bind(ORGANIZATION_ID, ...allowedShops)
      .first<{ total_due: number }>();

    // 결제수단별 합계 (승인 건, 전 기간). 3종 외 값은 other로 모으고 음수는 그대로 상쇄한다.
    const paymentRows = await runtime.DB.prepare(
      `SELECT p.method, COALESCE(SUM(p.amount), 0) AS total
         FROM payments p
         JOIN service_orders so
           ON so.id = p.service_order_id
          AND so.organization_id = p.organization_id
          AND so.shop_id = p.shop_id
        WHERE p.organization_id = ? AND so.status = 'approved' AND p.shop_id IN (${shopPlaceholders})
        GROUP BY p.method`,
    )
      .bind(ORGANIZATION_ID, ...allowedShops)
      .all<{ method: string; total: number }>();

    const paymentBreakdown = emptyPaymentBreakdown();
    for (const row of paymentRows.results) {
      if (row.method === 'card') paymentBreakdown.card += row.total;
      else if (row.method === 'cash') paymentBreakdown.cash += row.total;
      else if (row.method === 'transfer') paymentBreakdown.transfer += row.total;
      else if (row.method === 'rental_billing') paymentBreakdown.rentalBilling += row.total;
      else paymentBreakdown.other += row.total;
    }

    // 엑셀 내보내기 대상 건수 (excel_export 권한 지점 기준, /api/excel GET과 같은 조건)
    const exportShops = getAllowedShops(user, 'excel_export');
    let exportableOrders = 0;
    if (exportShops.length > 0) {
      const exportPlaceholders = exportShops.map(() => '?').join(',');
      const exportRow = await runtime.DB.prepare(
        `SELECT COUNT(id) AS export_count
           FROM service_orders
          WHERE organization_id = ? AND status = 'approved' AND shop_id IN (${exportPlaceholders})`,
      )
        .bind(ORGANIZATION_ID, ...exportShops)
        .first<{ export_count: number }>();
      exportableOrders = exportRow?.export_count ?? 0;
    }

    return Response.json({
      totalOrders: totals?.total_orders ?? 0,
      totalRevenue: totals?.total_revenue ?? 0,
      pendingReviewCount: pendingCount?.pending_count ?? 0,
      rentalOutstanding: rentalReceivables?.total_due ?? 0,
      paymentBreakdown,
      exportableOrders,
      shops: shopRows.results.map((r) => ({
        id: r.id,
        name: r.name || SHOP_NAMES[r.id] || r.id,
        orderCount: r.order_count,
        revenue: r.revenue,
      })),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
