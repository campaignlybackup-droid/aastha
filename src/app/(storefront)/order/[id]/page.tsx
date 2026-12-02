import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CheckCircle2, Clock, MessageCircle, Package, Truck, XCircle } from "lucide-react";

import { OrderSuccessTimer } from "@/components/storefront/order-success-timer";
import {
  OrderStatusBadge,
  OrderSummary,
  paymentStatusLabel,
} from "@/components/storefront/order-summary";
import { Button } from "@/components/ui/button";
import { Alert, Badge } from "@/components/ui/primitives";
import { db } from "@/lib/db";
import { publicEnv } from "@/lib/env";
import { buildWhatsAppLink } from "@/lib/whatsapp/link";
import { formatDateTime } from "@/lib/utils";
import { formatPrice } from "@/lib/money";
import { requireUser } from "@/server/auth";
import { getSetting } from "@/server/catalog";
import { confirmOrder } from "@/server/orders";

export const metadata: Metadata = {
  title: "Order confirmation",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

/**
 * Order confirmation.
 *
 * Reached straight after payment, and later from order history. V1 has no
 * courier tracking by design — the honest thing to show is what we actually
 * know (payment confirmed, dispatch window) plus a direct line to support.
 */
export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ pending?: string; success?: string; error?: string }>;
}) {
  const [{ id }, query, user] = await Promise.all([
    params,
    searchParams,
    requireUser(),
  ]);

  // Scoped by userId: one customer must never be able to read another's order
  // by guessing an id.
  let order = await db.order.findFirst({
    where: { id, userId: user.id },
    include: { items: { orderBy: { id: "asc" } } },
    // Include tracking fields so the customer can see the consignment number.
  });

  if (!order) notFound();



  const [contact, shipping] = await Promise.all([
    getSetting("contact"),
    getSetting("shipping"),
  ]);
  const whatsapp = contact.whatsapp || publicEnv.supportWhatsapp;

  const isPaid = order.paymentStatus === "PAID" || order.paymentStatus === "AUTHORIZED";
  const isConfirmed = isPaid || ["CONFIRMED", "PACKED", "SHIPPED", "DELIVERED"].includes(order.status);
  const isJustPaid = query.success === "1";
  // The browser callback could not verify, but the webhook may still land.
  const awaitingConfirmation = !isConfirmed && query.pending === "1";

  const isPartialCod = Boolean(order.internalNote?.includes("[PARTIAL_COD]"));
  const isExpressDelivery =
    order.shippingPaise >= 10000 ||
    Boolean(order.internalNote?.includes("[EXPRESS_DELIVERY]"));
  const deliveryWindowText = isExpressDelivery
    ? "within 3–4 days (Express Delivery)"
    : "within 14 days of order";
  const advancePaise = isPartialCod ? Math.round(order.totalPaise * 0.60) : order.totalPaise;
  const balanceOnDeliveryPaise = isPartialCod ? order.totalPaise - advancePaise : 0;

  return (
    <div className="u-container max-w-3xl py-12 md:py-16">
      {isJustPaid ? (
        <OrderSuccessTimer
          orderId={order.id}
          orderNumber={order.orderNumber}
          customerName={order.shipName.split(" ")[0]}
        />
      ) : null}

      {/* --- Headline ---------------------------------------------------- */}
      <div className="mb-10 text-center">
        {order.status === "CANCELLED" ? (
          <>
            <span className="mx-auto mb-5 flex size-14 items-center justify-center rounded-full bg-red-50">
              <XCircle className="size-7 text-red-600" aria-hidden="true" />
            </span>
            <h1 className="text-display-sm md:text-display-md">
              Order cancelled
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-content-muted">
              This order has been cancelled. If any payment was captured, our team will process a refund to your original payment method.
            </p>
          </>
        ) : order.status === "DELIVERED" ? (
          <>
            <span className="mx-auto mb-5 flex size-14 items-center justify-center rounded-full bg-success-50">
              <CheckCircle2
                className="size-7 text-success-700"
                aria-hidden="true"
              />
            </span>
            <h1 className="text-display-sm md:text-display-md">
              Order delivered
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-content-muted">
              Thank you for shopping with Aastha Silver &amp; Jewels, {order.shipName.split(" ")[0]}! We hope you love your authentic 925 sterling silver jewellery.
            </p>
          </>
        ) : order.status === "SHIPPED" ? (
          <>
            <span className="mx-auto mb-5 flex size-14 items-center justify-center rounded-full bg-brand-50">
              <Truck className="size-7 text-brand-700" aria-hidden="true" />
            </span>
            <h1 className="text-display-sm md:text-display-md">
              Order dispatched &amp; on the way
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-content-muted">
              Your jewellery is on its way, {order.shipName.split(" ")[0]}. You can track your package using the tracking details below.
            </p>
          </>
        ) : order.status === "PACKED" ? (
          <>
            <span className="mx-auto mb-5 flex size-14 items-center justify-center rounded-full bg-brand-50">
              <Package className="size-7 text-brand-700" aria-hidden="true" />
            </span>
            <h1 className="text-display-sm md:text-display-md">
              Order packed &amp; ready for dispatch
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-content-muted">
              Your order has been handcrafted, certified, and securely packed. It will be handed over to our delivery partner shortly and delivered {deliveryWindowText}.
            </p>
          </>
        ) : isConfirmed ? (
          <>
            <span className="mx-auto mb-5 flex size-14 items-center justify-center rounded-full bg-success-50">
              <CheckCircle2
                className="size-7 text-success-700"
                aria-hidden="true"
              />
            </span>
            <h1 className="text-display-sm md:text-display-md">
              {isJustPaid ? "Order placed successfully" : "Order confirmed"}
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-content-muted">
              Thank you, {order.shipName.split(" ")[0]}. We&rsquo;ve received your order and payment.
              {" "}Your order will be delivered {deliveryWindowText}.
            </p>
          </>
        ) : (
          <>
            <span className="mx-auto mb-5 flex size-14 items-center justify-center rounded-full bg-warning-50">
              <Clock className="size-7 text-warning-700" aria-hidden="true" />
            </span>
            <h1 className="text-display-sm md:text-display-md">
              {awaitingConfirmation
                ? "Confirming your payment"
                : "Order awaiting payment"}
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-content-muted">
              {query.error ? (
                <strong className="text-red-600 block mb-2">Error: {query.error}</strong>
              ) : null}
              {awaitingConfirmation
                ? "Your payment is being verified with the bank. This usually takes a few seconds — refresh in a moment. If money was debited, the order will confirm automatically."
                : "This order hasn't been paid for yet. You can complete it from your bag."}
            </p>
          </>
        )}
      </div>

      {/* --- Key facts ---------------------------------------------------- */}
      <div className="mb-8 grid gap-px overflow-hidden rounded-md border border-line bg-line sm:grid-cols-2 md:grid-cols-4">
        <Fact label="Order number" value={order.orderNumber} mono />
        <Fact
          label="Placed"
          value={formatDateTime(order.placedAt ?? order.createdAt)}
        />
        <Fact
          label="Payment"
          value={paymentStatusLabel(order.paymentStatus)}
        />
        <Fact
          label="Delivery"
          value={isExpressDelivery ? "Within 3–4 days (Express)" : "Within 14 days of order"}
        />
      </div>

      <div className="mb-8 flex flex-wrap items-center gap-3">
        <OrderStatusBadge status={order.status} />
        {isExpressDelivery ? (
          <Badge variant="accent" size="md">
            Express Delivery (3–4 days)
          </Badge>
        ) : null}
        {order.status === "PENDING" && !awaitingConfirmation && !isConfirmed ? (
          <Button asChild size="sm" variant="outline">
            <Link href="/cart">Complete payment</Link>
          </Button>
        ) : null}
      </div>

      {/* --- Tracking card (shown once a tracking number is assigned) ------ */}
      {order.trackingNumber ? (
        <TrackingCard
          trackingNumber={order.trackingNumber}
          shippedAt={order.shippedAt}
          isExpressDelivery={isExpressDelivery}
        />
      ) : null}

      {isConfirmed && isPartialCod ? (
        <Alert variant="info" className="mb-8">
          <strong>Partial COD Order Confirmed:</strong> You have paid the 60% advance of {formatPrice(advancePaise)}. Please pay the remaining balance of <strong>{formatPrice(balanceOnDeliveryPaise)}</strong> (40%) in cash or UPI to the courier upon delivery.
        </Alert>
      ) : null}

      {awaitingConfirmation ? (
        <Alert variant="info" className="mb-8">
          Don&rsquo;t place the order again — that would charge you twice. If
          this page still shows &ldquo;confirming&rdquo; after a few minutes,
          message us on WhatsApp with your order number.
        </Alert>
      ) : null}

      {/* --- Items and totals --------------------------------------------- */}
      <OrderSummary order={order} />

      {/* --- Support ------------------------------------------------------- */}
      <div className="mt-12 rounded-md border border-line bg-surface-sunken p-6 text-center">
        <h2 className="font-display text-xl">Need help with your order?</h2>
        <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-content-muted">
          Message us with your order number and we&rsquo;ll pick it up right
          away.
        </p>

        {whatsapp ? (
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            <Button asChild size="lg" className="bg-[#25D366] text-white hover:bg-[#1FB855]">
              <a
                href={buildWhatsAppLink(
                  whatsapp,
                  `Hi Aastha Silver & Jewels, I need help with order ${order.orderNumber}.`,
                )}
                target="_blank"
                rel="noopener noreferrer"
              >
                <MessageCircle aria-hidden="true" />
                Chat with us on WhatsApp
              </a>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link href="/account/orders">
                <Package aria-hidden="true" />
                All my orders
              </Link>
            </Button>
          </div>
        ) : null}

        {contact.phone ? (
          <p className="mt-4 text-xs text-content-subtle">
            Or call {contact.phone}
            {contact.hours ? ` · ${contact.hours}` : ""}
          </p>
        ) : null}
      </div>

      <div className="mt-8 text-center">
        <Link
          href="/shop"
          className="text-sm underline underline-offset-4 hover:text-[var(--color-accent)]"
        >
          Continue shopping
        </Link>
      </div>
    </div>
  );
}

function Fact({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="bg-surface-raised px-4 py-3.5">
      <dt className="u-eyebrow text-content-subtle">{label}</dt>
      <dd className={`mt-1 text-sm ${mono ? "font-medium tracking-wide" : ""}`}>
        {value}
      </dd>
    </div>
  );
}

function TrackingCard({
  trackingNumber,
  shippedAt,
  isExpressDelivery,
}: {
  trackingNumber: string;
  shippedAt: Date | null;
  isExpressDelivery?: boolean;
}) {
  return (
    <div className="mb-8 overflow-hidden rounded-xl border border-blue-200 bg-gradient-to-br from-blue-50 to-indigo-50">
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-blue-200 bg-blue-600 px-5 py-3">
        <Truck className="size-4 text-white" aria-hidden="true" />
        <span className="text-sm font-semibold text-white">Your shipment is on the way!</span>
      </div>

      <div className="px-5 py-4 space-y-4">
        {/* Tracking number display */}
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-blue-700 mb-1">
            India Post Tracking Number
          </p>
          <p className="font-mono text-2xl font-bold tracking-widest text-gray-800 select-all">
            {trackingNumber}
          </p>
          {shippedAt ? (
            <p className="mt-1 text-xs text-blue-600">
              Shipped on {formatDateTime(shippedAt)}
            </p>
          ) : null}
        </div>

        {/* Instructions */}
        <p className="text-sm text-blue-800 leading-relaxed">
          Use the tracking number above on the India Post website to see real-time
          delivery updates. Your parcel will be delivered{" "}
          {isExpressDelivery ? "within 3–4 days (Express Delivery)" : "within 14 days of your order date"}.
        </p>

        {/* CTA */}
        <a
          href="https://www.indiapost.gov.in/"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-blue-700 active:scale-95"
        >
          <Truck className="size-4" aria-hidden="true" />
          Track on India Post →
        </a>

        <p className="text-[11px] text-blue-500">
          Copy your tracking number, then paste it in the "Consignment Number" field
          on the India Post site.
        </p>
      </div>
    </div>
  );
}
