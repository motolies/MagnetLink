#import <Cocoa/Cocoa.h>
#import <assert.h>

extern void placeWindow(NSWindow *window, bool initial);

// 실제 화면 좌표에서 커서 기준 초기 배치, 정상 위치 유지, 이탈 복구를 검증한다.
int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 650, 450)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        placeWindow(window, true);
        NSRect centered = window.frame;
        NSScreen *active = window.screen;
        assert(active && NSMouseInRect(NSEvent.mouseLocation, active.frame, NO));
        assert(fabs(NSMidX(centered) - NSMidX(active.visibleFrame)) <= 1);
        assert(fabs(NSMidY(centered) - NSMidY(active.visibleFrame)) <= 1);
        for (NSScreen *screen in NSScreen.screens) {
            [window setFrameOrigin:screen.visibleFrame.origin];
            NSRect previous = window.frame;
            placeWindow(window, false);
            assert(NSEqualRects(previous, window.frame));
        }
        [window setFrameOrigin:NSMakePoint(-100000, -100000)];
        assert(!NSEqualRects(window.frame, centered));
        placeWindow(window, false);
        assert(NSEqualRects(window.frame, centered));
        NSLog(@"창 배치 검증 통과 (%lu개 화면)", (unsigned long)NSScreen.screens.count);
    }
}
