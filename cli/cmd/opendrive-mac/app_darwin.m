//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <CoreServices/CoreServices.h>
#import <sys/mount.h>
#import "_cgo_export.h"
#import "updates_darwin.h"

// Finder treats network volumes and regular favorite folders as separate
// lists. Only add a mounted loopback volume. Older macOS APIs can refuse a
// sidebar change, in which case Finder can still open the drive normally.
static void addVolume(NSURL *url) {
    struct statfs fs;
    if (statfs(url.fileSystemRepresentation, &fs) ||
        strcmp(fs.f_mntonname, url.fileSystemRepresentation) ||
        strcmp(fs.f_mntfromname, "127.0.0.1:/")) return;
    LSSharedFileListRef volumes = LSSharedFileListCreate(NULL, kLSSharedFileListFavoriteVolumes, NULL);
    if (!volumes) return;
    CFArrayRef items = LSSharedFileListCopySnapshot(volumes, NULL);
    // The same path can resolve to an earlier NFS server. Its bookmark
    // still resolves, but Finder hides it because the volume ID changed.
    // Refresh only this drive's entry, preserving its sidebar position.
    LSSharedFileListItemRef after = kLSSharedFileListItemLast;
    BOOL replaced = NO;
    if (items) {
        for (CFIndex i=0; i<CFArrayGetCount(items); i++) {
            LSSharedFileListItemRef item = (LSSharedFileListItemRef)CFArrayGetValueAtIndex(items, i);
            CFURLRef existing = LSSharedFileListItemCopyResolvedURL(item,
                kLSSharedFileListNoUserInteraction | kLSSharedFileListDoNotMountVolumes, NULL);
            if (existing) {
                BOOL matches = [[(__bridge NSURL *)existing path] isEqualToString:url.path];
                CFRelease(existing);
                if (matches) {
                    if (!replaced) {
                        after = i == 0 ? kLSSharedFileListItemBeforeFirst :
                            (LSSharedFileListItemRef)CFArrayGetValueAtIndex(items, i-1);
                    }
                    if (LSSharedFileListItemRemove(volumes, item) != noErr) {
                        CFRelease(items);
                        CFRelease(volumes);
                        return;
                    }
                    replaced = YES;
                }
            }
        }
    }
    LSSharedFileListItemRef entry = LSSharedFileListInsertItemURL(volumes,
        after, (__bridge CFStringRef)url.lastPathComponent, NULL, (__bridge CFURLRef)url, NULL, NULL);
    if (entry) CFRelease(entry);
    if (items) CFRelease(items);
    CFRelease(volumes);
}

int openVolume(const char *path) {
    __block BOOL opened = NO;
    dispatch_sync(dispatch_get_main_queue(), ^{
        NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path] isDirectory:YES];
        addVolume(url);
        opened = [[NSWorkspace sharedWorkspace] openURL:url];
    });
    return opened;
}

static void notice(NSString *title, NSString *text) {
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = title;
    alert.informativeText = text;
    [alert runModal];
}

void showError(const char *text) {
    dispatch_sync(dispatch_get_main_queue(), ^{
        notice(@"OpenDrive", [NSString stringWithUTF8String:text]);
    });
}

int confirmServer(const char *origin) {
    __block BOOL accepted = NO;
    dispatch_sync(dispatch_get_main_queue(), ^{
        NSString *server = [NSString stringWithUTF8String:origin];
        NSUserDefaults *prefs = NSUserDefaults.standardUserDefaults;
        NSString *key = [@"approved:" stringByAppendingString:server];
        if ([prefs boolForKey:key]) { accepted = YES; return; }
        [NSApp activateIgnoringOtherApps:YES];
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"Allow this OpenDrive server?";
        alert.informativeText = [NSString stringWithFormat:@"Only allow a server you recognize. This Mac will open its drives in Finder.\n\n%@",server];
        [alert addButtonWithTitle:@"Cancel"];
        [alert addButtonWithTitle:@"Allow"];
        accepted = [alert runModal] == NSAlertSecondButtonReturn;
        if (accepted) [prefs setBool:YES forKey:key];
    });
    return accepted;
}

@interface DriveDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic) BOOL receivedLink;
@property(nonatomic, strong) NSAlert *welcome;
@property(nonatomic, strong) ODInstallGate *gate;
#ifdef OPENDRIVE_SPARKLE
@property(nonatomic, strong) ODUpdates *updates;
#endif
@end

void finishLink(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        DriveDelegate *delegate = (DriveDelegate *)NSApp.delegate;
        [delegate.gate finishLink];
    });
}

@implementation DriveDelegate
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    self.receivedLink = YES;
    [self.welcome.window orderOut:nil];
    self.welcome = nil;
    if (urls.count != 1) return;
    if (![self.gate beginLink]) {
        notice(@"OpenDrive is updating", @"Click Open in Finder again after OpenDrive restarts.");
        return;
    }
    openLink((char *)urls.firstObject.absoluteString.UTF8String);
}
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    return self.gate.activeLinks ? NSTerminateCancel : NSTerminateNow;
}
- (void)dismissWelcome:(id)sender {
    [self.welcome.window orderOut:nil];
    self.welcome = nil;
}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
#ifdef OPENDRIVE_SPARKLE
    self.updates = [[ODUpdates alloc] init];
    [self.updates startWithGate:self.gate];
#endif
    NSUserDefaults *prefs = NSUserDefaults.standardUserDefaults;
    BOOL alreadyLaunched = [prefs boolForKey:@"OpenDriveHasLaunched"];
    [prefs setBool:YES forKey:@"OpenDriveHasLaunched"];
    if (self.receivedLink || alreadyLaunched) return;
    // A modal welcome would block incoming links until the user clicks OK.
    self.welcome = [[NSAlert alloc] init];
    self.welcome.messageText = @"OpenDrive is ready";
    self.welcome.informativeText = @"Click Open in Finder in your web console. Eject your drive under Locations when you’re done. Use the drive icon in the menu bar to manage updates.";
    NSButton *done = [self.welcome addButtonWithTitle:@"OK"];
    done.target = self;
    done.action = @selector(dismissWelcome:);
    [self.welcome layout];
    [self.welcome.window center];
    [NSApp activateIgnoringOtherApps:YES];
    [self.welcome.window makeKeyAndOrderFront:nil];
}
@end

void runApp(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        DriveDelegate *delegate = [[DriveDelegate alloc] init];
        delegate.gate = [[ODInstallGate alloc] init];
        app.delegate = delegate;
        [app run];
    }
}
