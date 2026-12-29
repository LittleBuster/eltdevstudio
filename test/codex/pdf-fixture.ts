// Two pages in memory, one carrying text and one a rotated drawing only.
export function fixture() {
  const stream = (commands: string) => '<< /Length ' + commands.length + ' >>\nstream\n' + commands + '\nendstream'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 300 150] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /Rotate 90 /Resources << >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream('BT /F1 16 Tf 12 60 Td (Packet "ACK" 0x7F) Tj ET'),
    stream('0 0 1 rg 60 10 90 60 re f'),
  ]
  let doc = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const offset = doc.length
    doc += i + 1 + ' 0 obj\n' + body + '\nendobj\n'
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = doc.length
  const size = objects.length + 1
  doc += 'xref\n0 ' + size + '\n0000000000 65535 f \n' + offsets.join('')
  doc += 'trailer\n<< /Size ' + size + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'
  return Buffer.from(doc)
}
