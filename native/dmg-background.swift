// Draw at both Finder scales. Coordinates in the layout are points from the top left.
import AppKit

let width = 660, height = 400
let out = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let productName = CommandLine.arguments[2]
let mint = NSColor(srgbRed: 0.34, green: 0.97, blue: 0.77, alpha: 1)
let blue = NSColor(srgbRed: 0.30, green: 0.81, blue: 1, alpha: 1)
func point(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: x, y: CGFloat(height) - y) }
func line(_ points: [NSPoint], _ color: NSColor, _ stroke: CGFloat = 1) {
    let path = NSBezierPath()
    path.lineCapStyle = .round
    path.lineJoinStyle = .round
    path.lineWidth = stroke
    path.move(to: points[0])
    for p in points.dropFirst() { path.line(to: p) }
    color.setStroke()
    path.stroke()
}
func label(_ parts: [(String, NSColor)], y: CGFloat, size: CGFloat, weight: NSFont.Weight) {
    let text = NSMutableAttributedString(string: "")
    for (part, color) in parts {
        text.append(NSAttributedString(string: part, attributes: [
            .foregroundColor: color, .font: NSFont.systemFont(ofSize: size, weight: weight)
        ]))
    }
    text.draw(at: point(330 - text.size().width / 2, y + text.size().height / 2))
}
func draw() {
    let top = NSColor(srgbRed: 0.044, green: 0.081, blue: 0.113, alpha: 1)
    let bottom = NSColor(srgbRed: 0.022, green: 0.043, blue: 0.077, alpha: 1)
    NSGradient(starting: top, ending: bottom)!.draw(in: NSRect(x: 0, y: 0, width: width, height: height), angle: -90)
    let items = [(156.0, mint), (504.0, blue)]
    for (x, color) in items {
        NSGradient(starting: color.withAlphaComponent(0.19), ending: color.withAlphaComponent(0))!
            .draw(fromCenter: point(x, 189), radius: 0, toCenter: point(x, 189), radius: 230, options: [])
    }
    for i in -12...24 {
        let x = CGFloat(i * 56)
        for dx in [-900.0, 900.0] {
            line([point(x, 400), point(x + dx, 0)], mint.withAlphaComponent(0.048), 0.6)
        }
    }
    label([(productName, mint)], y: 57, size: 33, weight: .bold)

    // The real app and Applications icons sit at the centres of these two wells.
    for (x, color) in items {
        let box = NSBezierPath(roundedRect: NSRect(x: x - 98, y: 400 - 301, width: 196, height: 185),
                               xRadius: 24, yRadius: 24)
        color.withAlphaComponent(0.042).setFill()
        box.fill()
        color.withAlphaComponent(0.24).setStroke()
        box.lineWidth = 1
        box.stroke()

        // Finder draws and selects the filename. Only paint its background.
        let plate = NSRect(x: x - 87, y: CGFloat(height) - 278, width: 174, height: 34)
        NSColor(srgbRed: 0.88, green: 0.96, blue: 0.95, alpha: 1).setFill()
        NSBezierPath(roundedRect: plate, xRadius: 9, yRadius: 9).fill()
    }
    for (index, x) in [263.0, 280.0, 297.0].enumerated() {
        let rect = NSRect(x: x - 4, y: 400 - 189 - 4, width: 8, height: 8)
        mint.withAlphaComponent(0.2 + 0.21 * CGFloat(index)).setFill()
        NSBezierPath(roundedRect: rect, xRadius: 2, yRadius: 2).fill()
    }
    line([point(315, 189), point(396, 189)], mint, 5)
    line([point(376, 169), point(396, 189), point(376, 209)], mint, 5)
    line([point(54, 315), point(606, 315)], mint.withAlphaComponent(0.17))
    label([("Перетащите ", .white), (productName, mint), (" в папку «Программы»", .white)],
          y: 352, size: 17, weight: .medium)
}
for scale in 1...2 {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width * scale, pixelsHigh: height * scale,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0)!
    bitmap.size = NSSize(width: width, height: height)
    NSGraphicsContext.saveGraphicsState()
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.current = context
    draw()
    context.flushGraphics()
    NSGraphicsContext.restoreGraphicsState()
    let name = scale == 1 ? "install.png" : "install@2x.png"
    try bitmap.representation(using: .png, properties: [:])!.write(to: out.appendingPathComponent(name))
}
