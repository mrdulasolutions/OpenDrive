#import <Cocoa/Cocoa.h>

// All state changes run on AppKit's main thread. A link is active from
// delivery through authorization, mount, eject and closing its server grant.
@interface ODInstallGate : NSObject
@property(nonatomic, readonly) NSUInteger activeLinks;
@property(nonatomic, readonly) BOOL pending;
@property(nonatomic) BOOL restarting;
- (BOOL)beginLink;
- (void)finishLink;
- (void)installWhenIdle:(dispatch_block_t)handler;
@end

#ifdef OPENDRIVE_SPARKLE
#import <Sparkle/Sparkle.h>

@interface ODUpdates : NSObject <SPUUpdaterDelegate, SPUStandardUserDriverDelegate, NSMenuDelegate>
@property(nonatomic, copy) void (^addDrives)(NSMenu *);
- (void)startWithGate:(ODInstallGate *)gate;
@end
#endif
