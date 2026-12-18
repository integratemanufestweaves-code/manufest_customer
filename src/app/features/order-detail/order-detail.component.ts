import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';

import { OrderService } from '../../core/services/order.service';
import { PaymentService } from '../../core/services/payment.service';
import { RazorpayCheckoutService } from '../../core/services/razorpay-checkout.service';
import { ProductService } from '../../core/services/product.service';
import { ShipmentService } from '../../core/services/shipment.service';
import { ReviewService } from '../../core/services/review.service';
import { InvoiceService } from '../../core/services/invoice.service';
import { InvoiceSummary } from '../../core/models/invoice.models';
import { saveBlob } from '../../core/utils/save-blob';
import { OrderDetail, OrderItem, ReturnMediaType, ReturnRequest, Shipment } from '../../core/models/order.models';
import { formatPrice } from '../../core/utils/format-price';
import { CUSTOMER_SUPPORT, RETURN_GUIDELINE } from '../../core/constants/customer-support';
import { isValidIndianMobile } from '../../core/utils/address-validation';

/** Mirrors `RETURN_WINDOW_DAYS` (backend, `manufest_be/src/config/env.schema.js`,
 * default 7) — added 2026-09-22 alongside `RETURN_WINDOW_EXPIRED`. There's
 * no API to read the configured value, so this is the same default,
 * hardcoded; it only gates which buttons this page shows; the backend's
 * own check is what's actually authoritative on every return-request call
 * regardless of what this constant says. */
const RETURN_WINDOW_DAYS = 7;

/** Return evidence limits — manufest_be RETURN_VIDEO_MAX_MB (default 50) /
 * RETURN_PHOTO_MAX_COUNT (default 4) and the 5MB photo cap. The backend
 * checks again; these only stop a doomed upload early. */
export const RETURN_VIDEO_MAX_MB = 50;
export const RETURN_PHOTO_MAX_COUNT = 4;
const RETURN_PHOTO_MAX_MB = 5;

/** One evidence file in the return form, from picking it to its upload. */
export interface EvidenceFile {
  key: string;
  name: string;
  status: 'uploading' | 'done' | 'error';
  uuid: string | null;
  error: string | null;
}

/** File -> bare base64 (no data: prefix), what the upload route takes. */
function readAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * `GET /customer/orders/list_by_id/:orderUuid` (`orders.api.js`) — full
 * order detail: shipping address snapshot, payment, and every seller
 * group's items. Cancel/return/replacement actions call back into the same
 * module's `POST /:orderUuid/cancel`, `POST /:orderUuid/return-request`
 * (bulk-capable, added 2026-09-22 — omit item uuids for the whole order),
 * and `.../order-items/:orderItemUuid/replacement-request` — see that
 * module's header comment for the eligibility rules each one enforces
 * server-side (cancel needs a 'pending'/'confirmed' item; return/replacement
 * need 'delivered'). Rather than duplicate that eligibility logic
 * client-side, buttons are shown a little more broadly and a rejected
 * action just surfaces the backend's own message (e.g. "Nothing in this
 * order can be cancelled").
 *
 * Cancel used to fire instantly on one click — no confirmation, no reason,
 * nothing recorded. That made it free to place-and-cancel repeatedly (each
 * cancel releases real reserved/sold inventory back to a seller). Now it's
 * a two-step flow, same shape as the existing return/replacement inline
 * form: clicking "Cancel order" opens a confirmation panel requiring a
 * reason (mirrors `orders.validation.js`'s now-required `reason` on
 * `POST /:orderUuid/cancel`) before the request actually fires.
 *
 * "Rate this product" (added 2026-10-07) posts to `product-reviews`
 * (`POST /customer/product-reviews`) for a `delivered` item — star rating
 * plus optional text. Each item's `review` (from the order detail) says
 * whether it's already reviewed; `reviewedItemUuids` covers reviews posted
 * during this visit, and an `ALREADY_REVIEWED` reply flips the item too.
 */
@Component({
  selector: 'app-order-detail',
  standalone: true,
  imports: [FormsModule, RouterLink],
  templateUrl: './order-detail.component.html',
  styleUrl: './order-detail.component.scss',
})
export class OrderDetailComponent implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly orderService = inject(OrderService);
  private readonly paymentService = inject(PaymentService);
  private readonly razorpayCheckout = inject(RazorpayCheckoutService);
  private readonly productService = inject(ProductService);
  private readonly shipmentService = inject(ShipmentService);
  private readonly reviewService = inject(ReviewService);
  private readonly invoiceService = inject(InvoiceService);

  readonly order = signal<OrderDetail | null>(null);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);

  /** `true` once "Cancel order" has been clicked and the confirmation +
   * reason panel is showing — separate from `cancelling` (the in-flight
   * request state) so the panel can be dismissed without ever calling the
   * API ("Never mind"). */
  readonly showCancelForm = signal(false);
  cancelReason = '';
  readonly cancelling = signal(false);
  readonly cancelError = signal<string | null>(null);

  /** "Request a call back": flags this order for the support team. */
  readonly showSupportForm = signal(false);
  supportPhone = '';
  supportMessage = '';
  readonly supportHours = CUSTOMER_SUPPORT.hours;
  readonly supportSubmitting = signal(false);
  readonly supportError = signal<string | null>(null);

  /** Which item's return form is open, if any. Returns are raised per item
   * (2026-11-18): each needs its own unboxing video. */
  readonly returnPanel = signal<{ mode: 'item'; orderItemUuid: string } | null>(null);
  returnReason = '';
  /** The customer confirms the package came in a Manufest cover (RETURN_GUIDELINE). */
  returnCoverConfirmed = false;
  readonly returnGuideline = RETURN_GUIDELINE;
  readonly returnSubmitting = signal(false);
  readonly returnError = signal<string | null>(null);
  readonly returnVideo = signal<EvidenceFile | null>(null);
  readonly returnPhotos = signal<EvidenceFile[]>([]);
  readonly returnVideoMaxMb = RETURN_VIDEO_MAX_MB;
  readonly returnPhotoMaxCount = RETURN_PHOTO_MAX_COUNT;
  /** Returns raised on this order, with pickup/refund progress. */
  readonly returns = signal<ReturnRequest[]>([]);
  private evidenceSeq = 0;

  /** `orderItemUuid` whose inline review form is open — `null` when none. */
  readonly reviewItemUuid = signal<string | null>(null);
  readonly reviewRating = signal(0);
  reviewText = '';
  readonly reviewSubmitting = signal(false);
  readonly reviewError = signal<string | null>(null);
  /** Items reviewed during this visit (or found to be already reviewed). */
  readonly reviewedItemUuids = signal<ReadonlySet<string>>(new Set());
  readonly ratingOptions = [1, 2, 3, 4, 5];
  readonly reviewMaxLength = 1000;

  private readonly brokenThumbnails = signal<ReadonlySet<string>>(new Set());

  /** In-flight state for "Complete payment" (see `order.razorpayOrder`'s
   * own doc comment) — re-opens Checkout.js against the SAME gateway order
   * created at checkout time, for a customer who closed the popup earlier
   * without paying. */
  readonly completingPayment = signal(false);
  readonly completePaymentError = signal<string | null>(null);

  /** `orderItemUuid` whose "Track package" panel is currently open —
   * shipment info is fetched lazily on demand (one extra call per item
   * expanded), not eagerly for the whole order, since most items will
   * never be expanded in a given visit. */
  readonly trackingOpenItemUuid = signal<string | null>(null);
  readonly trackingLoading = signal(false);
  readonly trackingError = signal<string | null>(null);
  readonly trackingData = signal<Shipment | null>(null);

  /** Invoices / bills of supply / credit notes for this order — one per
   * seller once their first item ships. Empty until then (card hidden). */
  readonly invoices = signal<InvoiceSummary[]>([]);
  readonly downloadingInvoiceUuid = signal<string | null>(null);
  readonly invoiceError = signal<string | null>(null);

  /** While the payment is still being confirmed (the customer's connection may
   * have dropped mid-payment; the server settles it from Razorpay's webhook or
   * its reconcile job) the page re-reads the order every few seconds, so it
   * flips to "placed" on its own instead of needing a manual refresh. Stops
   * after ~10 minutes — past that the server has abandoned or refunded it. */
  private static readonly PENDING_POLL_MS = 8000;
  private static readonly PENDING_POLL_MAX = 75;
  private pendingPollTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPollCount = 0;

  ngOnDestroy(): void {
    this.clearPendingPoll();
  }

  private clearPendingPoll(): void {
    if (this.pendingPollTimer !== null) {
      clearTimeout(this.pendingPollTimer);
      this.pendingPollTimer = null;
    }
  }

  private schedulePendingPoll(orderUuid: string): void {
    this.clearPendingPoll();
    const status = this.order()?.orderStatus;
    if (status !== 'awaiting_payment' && status !== 'payment_processing') return;
    if (this.pendingPollCount >= OrderDetailComponent.PENDING_POLL_MAX) return;
    this.pendingPollTimer = setTimeout(() => {
      this.pendingPollCount += 1;
      this.orderService.getOrder(orderUuid).subscribe({
        next: (order) => {
          const wasUnplaced = this.isUnplaced;
          this.order.set(order);
          if (wasUnplaced && !this.isUnplaced) this.loadInvoices(orderUuid);
          this.schedulePendingPoll(orderUuid);
        },
        // A dropped request is exactly the case being covered — keep trying.
        error: () => this.schedulePendingPoll(orderUuid),
      });
    }, OrderDetailComponent.PENDING_POLL_MS);
  }

  ngOnInit(): void {
    const orderUuid = this.route.snapshot.paramMap.get('orderUuid');
    if (!orderUuid) {
      this.error.set('Order not found.');
      this.loading.set(false);
      return;
    }
    this.load(orderUuid);
  }

  private load(orderUuid: string): void {
    this.pendingPollCount = 0;
    this.loading.set(true);
    this.error.set(null);
    this.orderService.getOrder(orderUuid).subscribe({
      next: (order) => {
        this.order.set(order);
        this.loading.set(false);
        this.loadInvoices(orderUuid);
        this.loadReturns(orderUuid);
        this.schedulePendingPoll(orderUuid);
      },
      error: (err) => {
        this.error.set(err?.message || 'Could not load this order.');
        this.loading.set(false);
      },
    });
  }

  /** Best-effort: without it the items just show their plain status. */
  private loadReturns(orderUuid: string): void {
    this.orderService.listReturns(orderUuid).subscribe({
      next: (list) => this.returns.set(list),
      error: () => this.returns.set([]),
    });
  }

  /** The latest return raised for this item, if any. */
  returnFor(item: OrderItem): ReturnRequest | null {
    return this.returns().find((r) => r.orderItemUuid === item.uuid) ?? null;
  }

  /** Where the customer's return stands, in plain words. */
  returnProgress(item: OrderItem): string | null {
    const ret = this.returnFor(item);
    if (!ret) return null;
    switch (ret.status) {
      case 'REQUESTED':
        return "Return requested. We're checking your unboxing video.";
      case 'REJECTED':
        return `Return not approved${ret.adminNote ? `: ${ret.adminNote}` : '.'}`;
      case 'APPROVED': {
        const pickup = ret.pickup;
        if (pickup?.dispatchStatus === 'delivered') {
          return 'Your return has reached the seller. Once they check it, your refund will be started.';
        }
        if (pickup?.dispatchStatus === 'picked_up' || pickup?.dispatchStatus === 'in_transit') {
          return `${pickup.courierName || 'The courier'} has picked up your return and it's on its way to the seller. Your refund starts once it reaches the seller.`;
        }
        if (pickup?.pickupScheduledDate) {
          return `Return approved. ${pickup.courierName || 'A courier'} will pick it up on ${this.formatDate(pickup.pickupScheduledDate)}. Keep it packed in its Manufest cover. Your refund starts once it reaches the seller.`;
        }
        return "Return approved. We're arranging a courier to pick it up and will show the pickup date here. Your refund starts once it reaches the seller.";
      }
      case 'RECEIVED':
        return 'The seller received your return. Your refund will be started shortly.';
      default:
        return 'Return complete. Your full refund has been started; it usually reaches your account in 5 to 7 working days.';
    }
  }

  /** Progress strip under a return: requested -> ... -> refunded. */
  returnSteps(item: OrderItem): { label: string; state: 'done' | 'current' | 'todo' | 'failed' }[] {
    const ret = this.returnFor(item);
    if (!ret) return [];
    if (ret.status === 'REJECTED') {
      return [
        { label: 'Requested', state: 'done' },
        { label: 'Not approved', state: 'failed' },
      ];
    }
    const dispatch = ret.pickup?.dispatchStatus ?? null;
    const reached: [string, boolean][] = [
      ['Requested', true],
      ['Approved', ret.status !== 'REQUESTED'],
      ['Picked up', ret.status === 'RECEIVED' || ret.status === 'COMPLETED' || (!!dispatch && ['picked_up', 'in_transit', 'delivered'].includes(dispatch))],
      ['Reached seller', ret.status === 'RECEIVED' || ret.status === 'COMPLETED' || dispatch === 'delivered'],
      ['Refunded', ret.status === 'COMPLETED'],
    ];
    const firstTodo = reached.findIndex(([, done]) => !done);
    return reached.map(([label, done], i): { label: string; state: 'done' | 'current' | 'todo' } => ({
      label,
      state: done ? 'done' : i === firstTodo ? 'current' : 'todo',
    }));
  }

  /** Best-effort: a failure here just leaves the invoices card hidden. */
  private loadInvoices(orderUuid: string): void {
    this.invoiceService.listForOrder(orderUuid).subscribe({
      next: (invoices) => this.invoices.set(invoices),
      error: () => this.invoices.set([]),
    });
  }

  invoiceLabel(invoice: InvoiceSummary): string {
    return { TAX_INVOICE: 'Tax invoice', BILL_OF_SUPPLY: 'Bill of supply', CREDIT_NOTE: 'Credit note' }[invoice.docType];
  }

  downloadInvoice(invoice: InvoiceSummary): void {
    if (this.downloadingInvoiceUuid()) return;
    this.downloadingInvoiceUuid.set(invoice.uuid);
    this.invoiceError.set(null);
    this.invoiceService.downloadPdf(invoice.uuid).subscribe({
      next: (blob) => {
        saveBlob(blob, `${invoice.invoiceNumber}.pdf`);
        this.downloadingInvoiceUuid.set(null);
      },
      error: () => {
        this.invoiceError.set('Could not download that document. Please try again.');
        this.downloadingInvoiceUuid.set(null);
      },
    });
  }

  formatPrice(n: number): string {
    return formatPrice(n);
  }

  formatDate(iso: string | null): string {
    if (!iso) return '';
    return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  statusLabel(status: string): string {
    const labels: Record<string, string> = {
      return_approved: 'Return approved',
      return_received: 'Return received',
      rto_received: 'Returned to seller',
      rto_completed: 'Returned to seller',
      lost: 'Lost in transit',
    };
    return labels[status] ?? status.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  }

  /** Customer-facing wording for a parcel's courier status. */
  dispatchLabel(status: string): string {
    const labels: Record<string, string> = {
      pending: 'Preparing your parcel',
      ready_to_ship: 'Packed, waiting for courier pickup',
      pickup_scheduled: 'Courier pickup scheduled',
      picked_up: 'Picked up by courier',
      in_transit: 'In transit',
      out_for_delivery: 'Out for delivery',
      undelivered: 'Delivery attempt failed. The courier will try again',
      delivered: 'Delivered',
      failed: 'There is a problem with this delivery. Please contact support',
      rto: 'Returning to seller',
    };
    return labels[status] ?? this.statusLabel(status);
  }

  /** A cancelled courier booking isn't a parcel on its way — show it as
   * "no tracking yet" rather than a dead AWB. */
  visibleShipment(shipment: Shipment | null): Shipment | null {
    if (!shipment || shipment.dispatchStatus === 'cancelled' || !shipment.trackingNumber) return null;
    return shipment;
  }

  /** Short explainer shown under a return-related item status so "Return
   * approved" doesn't read as a dead end while the refund is still moving. */
  returnStatusNote(status: OrderItem['itemStatus']): string | null {
    switch (status) {
      case 'return_requested':
        return 'Awaiting approval';
      case 'return_approved':
      case 'return_received':
        // returnProgress() shows the pickup / refund detail.
        return null;
      case 'returned':
        return 'Return complete';
      case 'rto_received':
      case 'rto_completed':
        return "Couldn't be delivered and went back to the seller. Your full refund has been started.";
      case 'lost':
        return 'The courier lost this parcel. Your full refund has been started.';
      default:
        return null;
    }
  }

  // ---- "I didn't receive this" ----

  readonly notReceivedItemUuid = signal<string | null>(null);
  notReceivedNote = '';
  readonly notReceivedSubmitting = signal(false);
  readonly notReceivedError = signal<string | null>(null);

  /** Offered for a short time after delivery (the backend says until when). */
  canReportNotReceived(item: OrderItem): boolean {
    const until = item.notReceivedReportableUntil;
    return item.itemStatus === 'delivered' && !item.notReceived && !!until && Date.parse(until) > Date.now();
  }

  /** What we tell the customer about their report. */
  notReceivedStatus(item: OrderItem): string | null {
    const report = item.notReceived;
    if (!report) return null;
    if (report.status === 'OPEN') return "You told us this didn't reach you. We're checking with the courier and will update you here.";
    const reply = report.resolutionNote ? ` ${report.resolutionNote}` : '';
    if (report.status === 'REFUNDED') return `We've refunded you for this item.${reply}`;
    return `We checked with the courier.${reply}`;
  }

  /** Only one item panel (return, not received, review, tracking) is open
   * at a time: opening one closes whichever was open, so two never stack. */
  private closeItemPanels(): void {
    if (!this.returnSubmitting()) this.returnPanel.set(null);
    if (!this.notReceivedSubmitting()) this.notReceivedItemUuid.set(null);
    if (!this.reviewSubmitting()) this.reviewItemUuid.set(null);
    this.trackingOpenItemUuid.set(null);
  }

  /** Which panel is open for this item — drives the active action button. */
  activePanel(item: OrderItem): 'return' | 'not_received' | 'review' | 'tracking' | null {
    if (this.returnPanel()?.orderItemUuid === item.uuid) return 'return';
    if (this.notReceivedItemUuid() === item.uuid) return 'not_received';
    if (this.reviewItemUuid() === item.uuid) return 'review';
    if (this.trackingOpenItemUuid() === item.uuid) return 'tracking';
    return null;
  }

  openNotReceivedForm(item: OrderItem): void {
    if (this.notReceivedItemUuid() === item.uuid) {
      this.closeNotReceivedForm();
      return;
    }
    this.closeItemPanels();
    this.notReceivedItemUuid.set(item.uuid);
    this.notReceivedNote = '';
    this.notReceivedError.set(null);
  }

  closeNotReceivedForm(): void {
    this.notReceivedItemUuid.set(null);
  }

  submitNotReceived(): void {
    const orderItemUuid = this.notReceivedItemUuid();
    if (!orderItemUuid || this.notReceivedSubmitting()) return;
    this.notReceivedSubmitting.set(true);
    this.notReceivedError.set(null);
    this.orderService.reportNotReceived(orderItemUuid, this.notReceivedNote.trim()).subscribe({
      next: (updated) => {
        this.notReceivedSubmitting.set(false);
        this.notReceivedItemUuid.set(null);
        this.order.set(updated);
      },
      error: (err) => {
        this.notReceivedSubmitting.set(false);
        this.notReceivedError.set(err?.message || 'Could not send this. Please try again.');
      },
    });
  }

  thumbnailSrc(item: OrderItem): string | null {
    if (this.brokenThumbnails().has(item.uuid)) return null;
    return this.productService.mediaSrc(item.product.primaryImage);
  }

  onThumbnailError(item: OrderItem): void {
    this.brokenThumbnails.update((set) => new Set(set).add(item.uuid));
  }

  get isCancellable(): boolean {
    const status = this.order()?.orderStatus;
    return !!status && !this.isUnplaced && !['cancelled', 'delivered', 'returned'].includes(status);
  }

  /** An online checkout that isn't an order yet (see the backend's
   * orderStatus.js): still waiting on Razorpay, or never paid. */
  get isUnplaced(): boolean {
    const status = this.order()?.orderStatus;
    return status === 'awaiting_payment' || status === 'payment_processing' || status === 'payment_failed';
  }

  checkPaymentAgain(): void {
    const order = this.order();
    if (order) this.load(order.uuid);
  }

  isWithinReturnWindow(deliveredAt: string | null): boolean {
    if (!deliveredAt) return false;
    const deadline = new Date(deliveredAt).getTime() + RETURN_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    return Date.now() <= deadline;
  }

  startCancelOrder(): void {
    this.cancelReason = '';
    this.cancelError.set(null);
    this.showCancelForm.set(true);
  }

  closeCancelForm(): void {
    this.showCancelForm.set(false);
  }

  confirmCancelOrder(): void {
    const order = this.order();
    if (!order) return;
    if (!this.cancelReason.trim()) {
      this.cancelError.set('Tell us why you\'re cancelling.');
      return;
    }
    this.cancelError.set(null);
    this.cancelling.set(true);
    this.orderService.cancelOrder(order.uuid, this.cancelReason.trim()).subscribe({
      next: (updated) => {
        this.order.set(updated);
        this.cancelling.set(false);
        this.showCancelForm.set(false);
      },
      error: (err) => {
        this.cancelError.set(err?.message || 'Could not cancel this order.');
        this.cancelling.set(false);
      },
    });
  }

  /** Starts from the delivery number, which the customer can change. */
  openSupportForm(): void {
    this.supportPhone = this.order()?.shippingAddress.phone ?? '';
    this.supportMessage = '';
    this.supportError.set(null);
    this.showSupportForm.set(true);
  }

  closeSupportForm(): void {
    this.showSupportForm.set(false);
  }

  submitSupportRequest(): void {
    const order = this.order();
    if (!order) return;
    const callbackPhone = this.supportPhone.trim();
    if (!isValidIndianMobile(callbackPhone)) {
      this.supportError.set('Enter a valid 10-digit mobile number.');
      return;
    }
    this.supportError.set(null);
    this.supportSubmitting.set(true);
    const message = this.supportMessage.trim();
    this.orderService.requestSupportCall(order.uuid, { callbackPhone, message: message || undefined }).subscribe({
      next: (updated) => {
        this.order.set(updated);
        this.supportSubmitting.set(false);
        this.showSupportForm.set(false);
      },
      error: (err) => {
        this.supportError.set(err?.message || 'Could not send your request. Please try again.');
        this.supportSubmitting.set(false);
      },
    });
  }

  completePayment(): void {
    const order = this.order();
    if (!order?.razorpayOrder) return;

    this.completePaymentError.set(null);
    this.completingPayment.set(true);

    this.razorpayCheckout
      .open(order.razorpayOrder, { name: order.shippingAddress.recipientName, contact: order.shippingAddress.phone })
      .then((result) => {
        if (result.outcome === 'dismissed') {
          // Let the backend settle it with Razorpay (placed, still
          // processing, or not placed) — only matters for an online
          // checkout that isn't an order yet; anything else is returned as-is.
          this.paymentService.dismissRazorpayPayment(order.uuid).subscribe({
            next: (updated) => {
              this.order.set(updated);
              this.completingPayment.set(false);
            },
            error: () => this.completingPayment.set(false),
          });
          return;
        }
        this.paymentService.verifyRazorpayPayment(order.uuid, result.payload).subscribe({
          next: (updated) => {
            this.order.set(updated);
            this.completingPayment.set(false);
          },
          error: (err) => {
            this.completePaymentError.set(err?.message || 'Could not confirm this payment. Please try again.');
            this.completingPayment.set(false);
            // The verify call may have already marked the attempt failed
            // server-side (e.g. bad signature) — reload so the payment
            // status shown here reflects that instead of going stale.
            this.load(order.uuid);
          },
        });
      });
  }

  openItemReturnForm(item: OrderItem): void {
    if (this.returnPanel()?.orderItemUuid === item.uuid) {
      this.closeReturnForm();
      return;
    }
    this.closeItemPanels();
    this.returnPanel.set({ mode: 'item', orderItemUuid: item.uuid });
    this.returnReason = '';
    this.returnCoverConfirmed = false;
    this.returnError.set(null);
    this.returnVideo.set(null);
    this.returnPhotos.set([]);
  }

  closeReturnForm(): void {
    if (this.returnSubmitting()) return;
    this.returnPanel.set(null);
  }

  /** Any evidence file still uploading — the form waits for it. */
  get returnUploading(): boolean {
    return this.returnVideo()?.status === 'uploading' || this.returnPhotos().some((p) => p.status === 'uploading');
  }

  onReturnVideoSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    let error: string | null = null;
    if (!file.type.startsWith('video/')) error = 'Choose a video file (MP4, MOV or WebM).';
    else if (file.size > RETURN_VIDEO_MAX_MB * 1024 * 1024) error = `The video is over ${RETURN_VIDEO_MAX_MB}MB. Record a shorter clip or at a lower quality.`;
    const entry: EvidenceFile = { key: `v${++this.evidenceSeq}`, name: file.name, status: error ? 'error' : 'uploading', uuid: null, error };
    this.returnVideo.set(entry);
    if (!error) this.uploadEvidence('video', file, entry.key);
  }

  onReturnPhotosSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    const room = RETURN_PHOTO_MAX_COUNT - this.returnPhotos().filter((p) => p.status !== 'error').length;
    files.slice(0, Math.max(room, 0)).forEach((file) => {
      let error: string | null = null;
      if (!file.type.startsWith('image/')) error = 'Not a photo.';
      else if (file.size > RETURN_PHOTO_MAX_MB * 1024 * 1024) error = `Over ${RETURN_PHOTO_MAX_MB}MB.`;
      const entry: EvidenceFile = { key: `p${++this.evidenceSeq}`, name: file.name, status: error ? 'error' : 'uploading', uuid: null, error };
      this.returnPhotos.update((list) => [...list, entry]);
      if (!error) this.uploadEvidence('image', file, entry.key);
    });
    if (files.length > room) this.returnError.set(`You can add up to ${RETURN_PHOTO_MAX_COUNT} photos.`);
  }

  removeReturnPhoto(key: string): void {
    this.returnPhotos.update((list) => list.filter((p) => p.key !== key));
  }

  private uploadEvidence(mediaType: ReturnMediaType, file: File, key: string): void {
    const panel = this.returnPanel();
    if (!panel) return;
    const update = (patch: Partial<EvidenceFile>) => {
      if (mediaType === 'video') this.returnVideo.update((v) => (v?.key === key ? { ...v, ...patch } : v));
      else this.returnPhotos.update((list) => list.map((p) => (p.key === key ? { ...p, ...patch } : p)));
    };
    readAsBase64(file)
      .then((fileBase64) => {
        this.orderService
          .uploadReturnMedia(panel.orderItemUuid, { mediaType, fileBase64, fileName: file.name, mimeType: file.type })
          .subscribe({
            next: (media) => update({ status: 'done', uuid: media.uuid }),
            error: (err) => update({ status: 'error', error: this.uploadErrorMessage(mediaType, err) }),
          });
      })
      .catch(() => update({ status: 'error', error: 'Could not read this file.' }));
  }

  /** Plain words for a failed evidence upload (never the raw HTTP text). */
  private uploadErrorMessage(mediaType: ReturnMediaType, err: { code?: string; message?: string } | null): string {
    if (err?.code === 'PAYLOAD_TOO_LARGE') {
      return mediaType === 'video'
        ? `This video is too large to upload. Record a shorter clip (under ${RETURN_VIDEO_MAX_MB}MB) and try again.`
        : `This photo is too large. Use one under ${RETURN_PHOTO_MAX_MB}MB.`;
    }
    if (err?.code === 'NETWORK_ERROR' || err?.code === 'UNKNOWN_ERROR') return 'Upload failed. Check your connection and try again.';
    return err?.message || 'Upload failed. Try again.';
  }

  get uploadedPhotoCount(): number {
    return this.returnPhotos().filter((p) => p.status === 'done').length;
  }

  confirmReturn(): void {
    const order = this.order();
    const panel = this.returnPanel();
    if (!order || !panel || this.returnSubmitting()) return;
    const video = this.returnVideo();
    if (!this.returnReason.trim()) {
      this.returnError.set("Tell us why you're returning this.");
      return;
    }
    if (video?.status !== 'done' || !video.uuid) {
      this.returnError.set(video?.status === 'uploading' ? 'Wait for the video to finish uploading.' : 'Add your unboxing video. It is required for a return.');
      return;
    }
    if (this.returnUploading) {
      this.returnError.set('Wait for the photos to finish uploading.');
      return;
    }
    if (!this.uploadedPhotoCount) {
      this.returnError.set('Add at least one photo of the item.');
      return;
    }
    if (!this.returnCoverConfirmed) {
      this.returnError.set('Returns are accepted only for packages delivered in a Manufest cover. Please confirm yours was.');
      return;
    }
    this.returnError.set(null);
    this.returnSubmitting.set(true);
    const photoMediaUuids = this.returnPhotos()
      .filter((p) => p.status === 'done' && p.uuid)
      .map((p) => p.uuid as string);

    this.orderService.requestItemReturn(panel.orderItemUuid, { reason: this.returnReason.trim(), videoMediaUuid: video.uuid, photoMediaUuids }).subscribe({
      next: (updated) => {
        this.order.set(updated);
        this.returnSubmitting.set(false);
        this.returnPanel.set(null);
        this.loadReturns(order.uuid);
      },
      error: (err) => {
        this.returnError.set(err?.message || 'Could not submit this return request.');
        this.returnSubmitting.set(false);
      },
    });
  }

  openReviewForm(item: OrderItem): void {
    if (this.reviewItemUuid() === item.uuid) {
      this.closeReviewForm();
      return;
    }
    this.closeItemPanels();
    this.reviewItemUuid.set(item.uuid);
    this.reviewRating.set(0);
    this.reviewText = '';
    this.reviewError.set(null);
  }

  closeReviewForm(): void {
    this.reviewItemUuid.set(null);
  }

  submitReview(): void {
    const orderItemUuid = this.reviewItemUuid();
    if (!orderItemUuid) return;
    if (!this.reviewRating()) {
      this.reviewError.set('Pick a star rating.');
      return;
    }
    this.reviewError.set(null);
    this.reviewSubmitting.set(true);

    const review = this.reviewText.trim();
    this.reviewService.create({ orderItemUuid, rating: this.reviewRating(), review: review || undefined }).subscribe({
      next: () => {
        this.reviewSubmitting.set(false);
        this.reviewItemUuid.set(null);
        this.markReviewed(orderItemUuid);
      },
      error: (err) => {
        this.reviewSubmitting.set(false);
        if (err?.code === 'ALREADY_REVIEWED') {
          this.reviewItemUuid.set(null);
          this.markReviewed(orderItemUuid);
          return;
        }
        this.reviewError.set(err?.message || 'Could not submit your review.');
      },
    });
  }

  private markReviewed(orderItemUuid: string): void {
    this.reviewedItemUuids.update((set) => new Set(set).add(orderItemUuid));
  }

  /** A shipment only ever exists for an item a seller has actually
   * dispatched — no point offering "Track package" any earlier. */
  canTrackPackage(item: OrderItem): boolean {
    return item.itemStatus === 'shipped' || item.itemStatus === 'delivered';
  }

  toggleTracking(item: OrderItem): void {
    if (this.trackingOpenItemUuid() === item.uuid) {
      this.trackingOpenItemUuid.set(null);
      return;
    }

    this.closeItemPanels();
    this.trackingOpenItemUuid.set(item.uuid);
    this.trackingData.set(null);
    this.trackingError.set(null);
    this.trackingLoading.set(true);

    this.shipmentService.getForItem(item.uuid).subscribe({
      next: (shipment) => {
        this.trackingLoading.set(false);
        this.trackingData.set(shipment);
      },
      error: (err) => {
        this.trackingLoading.set(false);
        this.trackingError.set(err?.message || 'Could not load tracking info.');
      },
    });
  }
}
