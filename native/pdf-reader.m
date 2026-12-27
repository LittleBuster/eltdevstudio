// One document per process. Accept PDF bytes from stdin only, never a path
// or URL. Stdout carries either a JSON array of pages or one JPEG.
#import <Foundation/Foundation.h>
#import <PDFKit/PDFKit.h>
#import <ImageIO/ImageIO.h>

enum { BadPDF = 2, Locked, CopyDenied, PageLimit, BadPage, TextLimit, BadImage, FileLimit };
static const NSUInteger MiB = 1024 * 1024;

static int output(NSData *data) {
    [[NSFileHandle fileHandleWithStandardOutput] writeData:data];
    return 0;
}

static int extract(PDFDocument *document) {
    NSMutableData *json = [NSMutableData data];
    [json appendBytes:"[" length:1];
    for (NSUInteger i = 0; i < document.pageCount; i++) {
        @autoreleasepool {
            PDFPage *page = [document pageAtIndex:i];
            if (!page) return BadPDF;
            NSString *text = page.string ?: @"";
            if (text.length > 8 * MiB) return TextLimit;
            NSData *part = [NSJSONSerialization dataWithJSONObject:text
                                                           options:NSJSONWritingFragmentsAllowed
                                                             error:nil];
            if (!part) return BadPDF;
            if (i) [json appendBytes:"," length:1];
            if (json.length + part.length + 1 > 8 * MiB) return TextLimit;
            [json appendData:part];
        }
    }
    [json appendBytes:"]" length:1];
    return output(json);
}

static int render(PDFPage *page) {
    CGPDFPageRef source = page.pageRef;
    if (!source) return BadPDF;
    CGRect box = CGPDFPageGetBoxRect(source, kCGPDFCropBox);
    if (CGRectIsEmpty(box) || !isfinite(box.size.width) || !isfinite(box.size.height)) return BadImage;
    const CGFloat longest = MAX(box.size.width, box.size.height);
    size_t width = MAX(1, round(2000 * (box.size.width / longest)));
    size_t height = MAX(1, round(2000 * (box.size.height / longest)));
    if (CGPDFPageGetRotationAngle(source) % 180) {
        size_t swap = width;
        width = height;
        height = swap;
    }
    CGColorSpaceRef rgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGBitmapInfo format = (CGBitmapInfo)kCGImageAlphaNoneSkipLast;
    CGContextRef ctx = CGBitmapContextCreate(NULL, width, height, 8, 0, rgb, format);
    CGColorSpaceRelease(rgb);
    if (!ctx) return BadImage;
    CGRect bounds = CGRectMake(0, 0, width, height);
    CGContextSetRGBFillColor(ctx, 1, 1, 1, 1);
    CGContextFillRect(ctx, bounds);
    CGContextConcatCTM(ctx, CGPDFPageGetDrawingTransform(source, kCGPDFCropBox, bounds, 0, true));
    CGContextDrawPDFPage(ctx, source);
    CGImageRef image = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (!image) return BadImage;
    NSMutableData *jpg = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)jpg,
                                                                  CFSTR("public.jpeg"), 1, NULL);
    if (!dest) {
        CGImageRelease(image);
        return BadImage;
    }
    NSDictionary *options = @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.92};
    CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)options);
    CGImageRelease(image);
    BOOL ok = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    if (!ok || !jpg.length || jpg.length > 6 * MiB) return BadImage;
    return output(jpg);
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        @try {
            if (argc != 2) return BadPage;
            NSFileHandle *input = [NSFileHandle fileHandleWithStandardInput];
            NSMutableData *bytes = [NSMutableData data];
            while (true) {
                @autoreleasepool {
                    NSData *part = [input readDataOfLength:65536];
                    if (!part.length) break;
                    if (bytes.length + part.length > 32 * MiB) return FileLimit;
                    [bytes appendData:part];
                }
            }
            PDFDocument *doc = [[PDFDocument alloc] initWithData:bytes];
            if (!doc) return BadPDF;
            if (doc.isLocked) return Locked;
            if (!doc.allowsCopying) return CopyDenied;
            if (!doc.pageCount) return BadPDF;
            if (doc.pageCount > 2000) return PageLimit;
            if (!strcmp(argv[1], "text")) return extract(doc);
            char *end;
            unsigned long page = strtoul(argv[1], &end, 10);
            if (*end || !page || page > doc.pageCount) return BadPage;
            return render([doc pageAtIndex:page - 1]);
        } @catch (NSException *exception) {
            return BadPDF;
        }
    }
}
