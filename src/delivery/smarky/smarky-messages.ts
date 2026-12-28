export interface TrackingSummary {
  lines: { name: string; quantity: number; subtotal: number; details: string[] }[];
  foodAmount: number;
  deliveryAmount: number;
  totalAmount: number;
  paymentMethod: string;
  deliveryFeePaid: boolean;
  note: string | null;
}

/** Tope de un mensaje de texto de WhatsApp: pasado esto el envío falla entero y el cliente se queda sin link. */
const WHATSAPP_TEXT_LIMIT = 4096;

function bs(amount: number): string {
  return `Bs ${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
}

/** Desglose del pedido tal como lo lee el cliente. El QR cobra solo la comida: el envío se paga al repartidor. */
function summaryLines(summary: TrackingSummary): string[] {
  const out = ['', '🧾 *Tu pedido*'];
  for (const line of summary.lines) {
    out.push(`• ${line.quantity}x ${line.name} — ${bs(line.subtotal)}`);
    for (const detail of line.details) out.push(`   _${detail}_`);
  }
  out.push('', `Comida: ${bs(summary.foodAmount)}`, `Envío: ${bs(summary.deliveryAmount)}`, `*Total: ${bs(summary.totalAmount)}*`);
  if (summary.paymentMethod === 'cash') {
    out.push(`💵 Pagas ${bs(summary.totalAmount)} en efectivo al recibir`);
  } else if (summary.paymentMethod === 'qr') {
    out.push('✅ Comida pagada por QR');
    if (summary.deliveryFeePaid) out.push('✅ Envío pagado');
    else if (summary.deliveryAmount > 0) out.push(`🛵 Al repartidor le pagas solo el envío: ${bs(summary.deliveryAmount)}`);
  }
  const note = summary.note?.split('\n').map((part) => part.trim()).filter(Boolean).join(', ');
  if (note) out.push('', `📝 Nota: ${note}`);
  return out;
}

/**
 * Mensaje de WhatsApp con el link de seguimiento y el código de entrega. El código
 * se entrega una sola vez: va en este mensaje y no se guarda ni se escribe en logs.
 */
export function buildTrackingMessage(input: {
  orderNumber: string;
  trackingUrl: string;
  deliveryCode: string | null;
  /** Sin él (no se pudo leer) el mensaje sale igual: el link es lo que no puede faltar. */
  summary?: TrackingSummary | null;
}): string {
  const lines = [
    `¡Listo! Tenemos tu pedido ${input.orderNumber} confirmado y ya pasa a cocina 🙌`,
    '',
    `*Sigue tu pedido, mira por dónde va tu Delivery AQUÍ*: ${input.trackingUrl}`,
  ];
  if (input.deliveryCode) {
    lines.push(
      '',
      `Código de entrega: ${input.deliveryCode}`,
      'Díselo al repartidor solo cuando tengas tu pedido en la mano.',
    );
  }
  const base = lines.join('\n');
  if (!input.summary) return base;
  const full = [base, ...summaryLines(input.summary)].join('\n');
  return full.length <= WHATSAPP_TEXT_LIMIT ? full : base;
}

/** Teléfono de `customers` (E.164 o solo dígitos) a E.164 con `+`, o null si no es válido. */
export function toE164(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
}
