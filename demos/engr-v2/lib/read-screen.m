// macOS Vision. Read a single local screenshot from stdin and return visible text centres.
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
int main(void) {
  @autoreleasepool {
    NSData *bytes = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
    VNRecognizeTextRequest *req = [VNRecognizeTextRequest new];
    req.recognitionLanguages = @[@"zh-Hans", @"en-US"];
    req.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
    req.usesLanguageCorrection = NO;
    VNImageRequestHandler *h = [[VNImageRequestHandler alloc] initWithData:bytes options:@{}];
    if (![h performRequests:@[req] error:nil]) return 1;
    NSMutableArray *out = [NSMutableArray array];
    for (VNRecognizedTextObservation *o in req.results) {
      VNRecognizedText *t = [o topCandidates:1].firstObject;
      if (t.confidence < 0.5) continue;
      [out addObject:@[t.string,@(CGRectGetMidX(o.boundingBox)),@(1-CGRectGetMidY(o.boundingBox))]];
    }
    [[NSFileHandle fileHandleWithStandardOutput] writeData:[NSJSONSerialization dataWithJSONObject:out options:0 error:nil]];
  }
  return 0;
}
