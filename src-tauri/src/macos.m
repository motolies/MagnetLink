#import <Cocoa/Cocoa.h>

// 전체 화면에서는 위치를 유지하고, 제목 표시줄을 잡을 수 없을 때만 복구한다.
void placeWindow(NSWindow *window, bool initial) {
    if (window.styleMask & NSWindowStyleMaskFullScreen) return;
    NSRect frame = window.frame;
    CGFloat height = NSHeight(frame) - NSHeight([window contentRectForFrameRect:frame]);
    if (height <= 0) height = 28;
    NSRect title = NSMakeRect(NSMinX(frame), NSMaxY(frame)-height, NSWidth(frame), height);
    NSScreen *active = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    for (NSScreen *screen in NSScreen.screens) {
        NSRect overlap = NSIntersectionRect(title, screen.visibleFrame);
        if (!initial && NSWidth(overlap) >= MIN(50, NSWidth(frame)) && NSHeight(overlap) >= height/2) return;
        if (NSMouseInRect(NSEvent.mouseLocation, screen.frame, NO)) active = screen;
    }
    if (!active) return;
    NSRect visible = active.visibleFrame;
    CGFloat width = MIN(NSWidth(frame), NSWidth(visible));
    CGFloat size = MIN(NSHeight(frame), NSHeight(visible));
    [window setFrame:NSMakeRect(floor(NSMidX(visible)-width/2), floor(NSMidY(visible)-size/2), width, size) display:YES];
}

// 화면 구성 변경을 관찰하고 릴리즈 번들에서만 기본 처리 앱 등록을 요청한다.
void configureWindow(NSWindow *window) {
    window.restorable = NO;
    window.collectionBehavior = (window.collectionBehavior & ~NSWindowCollectionBehaviorCanJoinAllSpaces)
        | NSWindowCollectionBehaviorMoveToActiveSpace | NSWindowCollectionBehaviorFullScreenAuxiliary;
    placeWindow(window, true);
    __weak NSWindow *weakWindow = window;
    [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationDidChangeScreenParametersNotification
        object:nil queue:NSOperationQueue.mainQueue usingBlock:^(__unused NSNotification *note) {
            if (weakWindow) placeWindow(weakWindow, false);
        }];
    NSBundle *bundle = NSBundle.mainBundle;
    if (![bundle.bundleIdentifier isEqualToString:@"kr.hvy.magnetlink"]) return;
    NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
    NSURL *handler = [workspace URLForApplicationToOpenURL:[NSURL URLWithString:@"magnet:?xt=test"]];
    if (![handler isEqual:bundle.bundleURL]) {
        [workspace setDefaultApplicationAtURL:bundle.bundleURL toOpenURLsWithScheme:@"magnet"
            completionHandler:^(NSError *error) {
                if (error) NSLog(@"기본 앱 등록 실패: %@", error.localizedDescription);
            }];
    }
}

// UTF-8 원문을 일반 텍스트로 쓰고 실제 쓰기 결과를 반환한다.
bool copyText(const unsigned char *bytes, size_t length) {
    NSString *text = [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    [board clearContents];
    return [board setString:text forType:NSPasteboardTypeString];
}
