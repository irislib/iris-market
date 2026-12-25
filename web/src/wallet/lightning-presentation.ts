import qrcode from 'qrcode-generator';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
/** The Lightning invoice somebody pasted. Its checksum tells a whole one from one that was cut off or mistyped. */
export function wholeInvoice(value: string): string | undefined {
  const invoice = value.trim().replace(/^lightning:/i, '').toLowerCase(), split = invoice.lastIndexOf('1');
  if (invoice.length > 16384 || !/^ln(?:bc|tb|bcrt)[0-9]*[munp]?1[023456789acdefghjklmnpqrstuvwxyz]+$/.test(invoice)) return;
  const prefix = [...invoice.slice(0, split)].map(letter => letter.charCodeAt(0));
  let check = 1;
  for (const part of [...prefix.map(code => code >> 5), 0, ...prefix.map(code => code & 31), ...[...invoice.slice(split + 1)].map(letter => CHARSET.indexOf(letter))]) {
    const top = check >>> 25;
    check = (check & 0x1ffffff) << 5 ^ part;
    GENERATOR.forEach((value, bit) => { if (top >>> bit & 1) check ^= value; });
  }
  return check === 1 ? invoice : undefined;
}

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
