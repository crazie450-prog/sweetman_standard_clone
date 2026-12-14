export interface PdfPage {
  photo?: { jpeg: Buffer; width: number; height: number }
  text?: string
}

const ascii = (text: string) => Buffer.from(text, 'latin1')

const stream = (dictionary: string, data: Buffer) =>
  Buffer.concat([
    ascii(`<< ${dictionary} /Length ${data.length} >>\nstream\n`),
    data,
    ascii('\nendstream'),
  ])

export function pdfOf(page: PdfPage): Buffer {
  const drawing = [
    page.photo ? `q ${page.photo.width / 4} 0 0 ${page.photo.height / 4} 72 72 cm /Photo Do Q` : '',
    page.text ? `BT /Body 12 Tf 72 720 Td (${page.text}) Tj ET` : '',
  ]
    .filter(Boolean)
    .join('\n')
  const resources = [
    page.photo ? '/XObject << /Photo 5 0 R >>' : '',
    page.text ? '/Font << /Body 6 0 R >>' : '',
  ].join(' ')
  const objects = [
    ascii('<< /Type /Catalog /Pages 2 0 R >>'),
    ascii('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    ascii(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents 4 0 R >>`,
    ),
    stream('', ascii(drawing)),
    page.photo
      ? stream(
          `/Type /XObject /Subtype /Image /Width ${page.photo.width} /Height ${page.photo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`,
          page.photo.jpeg,
        )
      : ascii('null'),
    ascii('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ]
  const parts = [ascii('%PDF-1.4\n')]
  const offsets: number[] = []
  let length = parts[0].length
  objects.forEach((body, i) => {
    const object = Buffer.concat([ascii(`${i + 1} 0 obj\n`), body, ascii('\nendobj\n')])
    offsets.push(length)
    parts.push(object)
    length += object.length
  })
  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    'startxref',
    String(length),
    '%%EOF',
    '',
  ].join('\n')
  return Buffer.concat([...parts, ascii(xref)])
}
