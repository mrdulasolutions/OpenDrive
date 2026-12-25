// Render the OpenDrive console mark at native macOS icon sizes.
import AppKit
let directory = URL(fileURLWithPath: CommandLine.arguments[1])
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = points * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        let s = CGFloat(pixels) / 32
        NSGraphicsContext.current!.cgContext.scaleBy(x: s, y: s)
        let background = NSBezierPath(roundedRect: NSRect(x: 2.5,y: 2.5,width: 27,height: 27), xRadius: 6.4, yRadius: 6.4)
        NSGradient(starting: NSColor(white: 0.25, alpha: 1), ending: NSColor(white: 0.09, alpha: 1))!.draw(in: background, angle: -65)
        let accent = NSColor(srgbRed: 0.91, green: 0.31, blue: 0.07, alpha: 1)
        accent.setStroke()
        background.lineWidth = 0.55
        background.stroke()
        NSColor.white.setFill()
        NSBezierPath(roundedRect: NSRect(x: 7,y: 8.6,width: 18,height: 12), xRadius: 2, yRadius: 2).fill()
        NSBezierPath(roundedRect: NSRect(x: 7,y: 16,width: 9,height: 7.2), xRadius: 2, yRadius: 2).fill()
        let bolt = NSBezierPath()
        bolt.move(to: NSPoint(x: 18,y: 19.4))
        for (x,y) in [(12.6,14.4),(16.0,14.4),(14.3,10.1),(19.7,15.5),(16.7,15.5)] {
            bolt.line(to: NSPoint(x: x, y: y))
        }
        accent.setFill()
        bolt.fill()
        NSGraphicsContext.current = nil
        let name = "icon_\(points)x\(points)" + (scale == 2 ? "@2x" : "") + ".png"
        try bitmap.representation(using: .png, properties: [:])!.write(to: directory.appendingPathComponent(name))
    }
}
