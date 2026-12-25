//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <CoreServices/CoreServices.h>
#import <sys/mount.h>
#import "_cgo_export.h"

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
    BOOL found = NO;
    if (items) {
        for (CFIndex i=0; i<CFArrayGetCount(items); i++) {
            LSSharedFileListItemRef item = (LSSharedFileListItemRef)CFArrayGetValueAtIndex(items, i);
            CFURLRef existing = LSSharedFileListItemCopyResolvedURL(item,
                kLSSharedFileListNoUserInteraction | kLSSharedFileListDoNotMountVolumes, NULL);
            if (existing) {
                found = [[(__bridge NSURL *)existing path] isEqualToString:url.path];
                CFRelease(existing);
                if (found) break;
            }
        }
        CFRelease(items);
    }
    if (!found) {
        LSSharedFileListItemRef item = LSSharedFileListInsertItemURL(volumes,
            kLSSharedFileListItemLast, NULL, NULL, (__bridge CFURLRef)url, NULL, NULL);
        if (item) CFRelease(item);
    }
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
@end

@implementation DriveDelegate
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    self.receivedLink = YES;
    if (urls.count == 1) openLink((char *)urls.firstObject.absoluteString.UTF8String);
}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    if (!self.receivedLink) {
        notice(@"OpenDrive is ready", @"In your OpenDrive web console, choose Mount drive and click Open in Finder. Eject the drive under Locations when you’re done.");
    }
}
@end

void runApp(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        DriveDelegate *delegate = [[DriveDelegate alloc] init];
        app.delegate = delegate;
        [app run];
    }
}
