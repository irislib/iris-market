import qrcode from 'qrcode-generator';

/** Local presentation only. This neither requests an invoice nor claims payment. */
export function lightningPresentation(value: string): { uri: string; image: string } | undefined {
  const invoice = value.trim().replace(/^lightning:/i, '');
  // Accept only a bounded BOLT11 payload, never a mint-supplied arbitrary URI.
  if (invoice.length > 4096 || invoice.length < 100 ||
      invoice !== invoice.toLowerCase() && invoice !== invoice.toUpperCase() ||
      !/^ln(?:bc|tb|bcrt)[0-9]*[munp]?1[023456789acdefghjklmnpqrstuvwxyz]+$/i.test(invoice)) return;
  const image = draw(invoice.toUpperCase(), 'M', 'Alphanumeric');
  // Copy remains available if a very large invoice cannot fit.
  return image ? { uri: 'lightning:' + invoice.toLowerCase(), image } : undefined;
}

/** Longer payment codes make a picture too fine for a phone to read from a screen. The apps use the same limit. */
export const SCANNABLE = 1500;
export const paymentCodeImage = (code: string) => code && code.length <= SCANNABLE ? draw(code, 'L', 'Byte') : undefined;

function draw(text: string, level: 'L' | 'M', mode: 'Alphanumeric' | 'Byte'): string | undefined {
  try {
    const qr = qrcode(0, level);
    qr.addData(text, mode);
    qr.make();
    // Four-module white quiet zone, including in dark mode. No remote QR service.
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true }));
  } catch { return; }
}
