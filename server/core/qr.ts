import QRCode from 'qrcode';

/**
 * A QR code as an SVG data URL. Level L by default keeps long profile links readable on a phone;
 * a value too long for a QR code rejects.
 */
export async function qrDataUrl(value: string, errorCorrectionLevel: 'L' | 'M' = 'L'): Promise<string> {
  const svg = await QRCode.toString(value, { type: 'svg', margin: 2, errorCorrectionLevel });
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}
