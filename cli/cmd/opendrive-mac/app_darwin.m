//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <CoreServices/CoreServices.h>
#import <sys/mount.h>
#import <ServiceManagement/ServiceManagement.h>
#import <Security/Security.h>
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

// Login restores the Locations entry without opening a window per drive.
void pinVolume(const char *path) {
    dispatch_sync(dispatch_get_main_queue(), ^{
        addVolume([NSURL fileURLWithPath:[NSString stringWithUTF8String:path] isDirectory:YES]);
    });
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

// The app's local login keychain owns this item. Neither the credential
// nor its destination is read from a preferences file or a launch argument.
static NSDictionary *driveItem(void) {
    return @{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService:@"com.mrdulasolutions.opendrive.finder.saved-drives",
             (__bridge id)kSecAttrAccount:@"OpenDrive for Mac"};
}
char *readDrives(void) {
    @autoreleasepool {
        NSMutableDictionary *query = [NSMutableDictionary dictionaryWithDictionary:driveItem()];
        query[(__bridge id)kSecReturnData] = @YES;
        CFTypeRef data = NULL;
        OSStatus result = SecItemCopyMatching((__bridge CFDictionaryRef)query, &data);
        if (result == errSecItemNotFound) return strdup("{}");
        if (result != errSecSuccess || !data) return NULL;
        NSString *value = [[NSString alloc] initWithData:(__bridge NSData *)data encoding:NSUTF8StringEncoding];
        CFRelease(data);
        char *copy = value ? strdup(value.UTF8String) : NULL;
        [value release];
        return copy;
    }
}
int writeDrives(const char *json) {
    @autoreleasepool {
        NSDictionary *query = driveItem();
        if (!strcmp(json, "{}")) {
            OSStatus result = SecItemDelete((__bridge CFDictionaryRef)query);
            return result == errSecSuccess || result == errSecItemNotFound;
        }
        NSDictionary *update = @{(__bridge id)kSecValueData:[NSData dataWithBytes:json length:strlen(json)]};
        OSStatus result = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)update);
        if (result == errSecItemNotFound) {
            NSMutableDictionary *item = [NSMutableDictionary dictionaryWithDictionary:query];
            [item addEntriesFromDictionary:update];
            item[(__bridge id)kSecAttrLabel] = @"OpenDrive saved drives";
            result = SecItemAdd((__bridge CFDictionaryRef)item, NULL);
        }
        return result == errSecSuccess;
    }
}

static BOOL registerLogin(void) {
    if (@available(macOS 13.0, *)) {
        SMAppService *service = SMAppService.mainAppService;
        SMAppServiceStatus status = service.status;
        if (status == SMAppServiceStatusEnabled) return YES;
        if (status == SMAppServiceStatusRequiresApproval) return NO;
        // On a fresh install there may be no Background Task Management
        // record yet. Both NotFound and NotRegistered need registration.
        NSError *error = nil;
        BOOL registered = [service registerAndReturnError:&error];
        SMAppServiceStatus after = service.status;
        NSLog(@"OpenDrive login registration: before=%ld registered=%d after=%ld error=%@/%ld",
              (long)status, registered, (long)after, error.domain, (long)error.code);
        return after == SMAppServiceStatusEnabled;
    }
    return NO;
}
int enableLogin(void) {
    __block BOOL ok = NO;
    dispatch_sync(dispatch_get_main_queue(), ^{ ok = registerLogin(); });
    return ok;
}

@interface DriveDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic) BOOL receivedLink;
@property(nonatomic) BOOL loggingOut;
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
        if (delegate.loggingOut && !delegate.gate.activeLinks) {
            delegate.loggingOut = NO;
            [NSApp replyToApplicationShouldTerminate:YES];
        }
    });
}

void scheduleRestore(const char *identifier) {
    NSString *driveID = [[NSString alloc] initWithUTF8String:identifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        DriveDelegate *delegate = (DriveDelegate *)NSApp.delegate;
        if (!delegate.loggingOut && [delegate.gate beginLink]) driveAction((char *)driveID.UTF8String, "auto");
    });
    [driveID release];
}

@implementation DriveDelegate

- (void)toggleLogin:(NSMenuItem *)sender {
    if (@available(macOS 13.0, *)) {
        SMAppService *service = SMAppService.mainAppService;
        if (service.status == SMAppServiceStatusEnabled) {
            NSError *error = nil;
            if (![service unregisterAndReturnError:&error]) notice(@"Open at Login", error.localizedDescription);
        } else if (!registerLogin()) {
            notice(@"Allow OpenDrive at login", @"Turn on OpenDrive in System Settings → General → Login Items.");
            [SMAppService openSystemSettingsLoginItems];
        }
    }
}
- (void)openConsole:(NSMenuItem *)sender {
    NSURL *url = [NSURL URLWithString:sender.representedObject];
    if ([url.scheme isEqualToString:@"https"] && url.host.length) {
        [NSWorkspace.sharedWorkspace openURL:url];
    } else {
        notice(@"Connect a workspace", @"Sign in to your OpenDrive site and choose Mount drive to add your first drive.");
    }
}
- (void)useDrive:(NSMenuItem *)sender {
    NSDictionary *info = sender.representedObject;
    NSString *action = info[@"action"];
    NSDictionary *d = info[@"drive"];
    if ([action isEqualToString:@"forget"]) {
        NSAlert *alert = [[[NSAlert alloc] init] autorelease];
        alert.messageText = [NSString stringWithFormat:@"Forget %@?",d[@"Name"]];
        alert.informativeText = @"This removes your saved access on this Mac. Your files stay on the drive.";
        [alert addButtonWithTitle:@"Cancel"];
        [alert addButtonWithTitle:@"Forget Drive"];
        if ([alert runModal] != NSAlertSecondButtonReturn) return;
    }
    if (!self.loggingOut && [self.gate beginLink]) driveAction((char *)[d[@"ID"] UTF8String],(char *)action.UTF8String);
}
- (void)addDriveItems:(NSMenu *)menu {
    char *raw = driveMenu();
    NSDictionary *list = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:raw length:strlen(raw)] options:0 error:nil];
    free(raw);
    NSArray *drives = list[@"Drives"];
    NSString *origin = list[@"Origin"];
    if (!origin.length) origin = [drives.firstObject objectForKey:@"Origin"];
    __block NSInteger at = 1;
    NSMenuItem *(^add)(NSString *, SEL, id) = ^NSMenuItem *(NSString *title, SEL action, id info) {
        NSMenuItem *item = [menu insertItemWithTitle:title action:action keyEquivalent:@"" atIndex:at++];
        item.representedObject = info;
        item.target = self;
        item.enabled = action != NULL && !self.gate.restarting;
        return item;
    };
    add(@"Open Web App", @selector(openConsole:), origin);
    for (NSDictionary *d in drives) {
        [menu insertItem:NSMenuItem.separatorItem atIndex:at++];
        BOOL active = [d[@"Mounted"] boolValue], busy = [d[@"Busy"] boolValue];
        NSString *name = d[@"Name"];
        NSString *status = d[@"Status"];
        if (busy) status = @"Working…";
        if (!status.length) status = active ? @"Connected" : @"Ejected";
        NSString *mode = [d[@"ReadOnly"] boolValue] ? @"View only" : @"Read & edit";
        NSString *duration = [d[@"Saved"] boolValue] ? @"Saved" : @"Temporary";
        add([NSString stringWithFormat:@"%@ · %@ · %@",status,mode,duration],NULL,nil);
        SEL command = busy ? NULL : @selector(useDrive:);
        NSString *title = active ? [NSString stringWithFormat:@"Open %@ in Finder",name] : [@"Reconnect " stringByAppendingString:name];
        add(title,command,@{@"drive":d,@"action":active ? @"open" : @"connect"}).toolTip = d[@"Origin"];
        if (active) add([@"Eject " stringByAppendingString:name],command,@{@"drive":d,@"action":@"eject"});
        else add([NSString stringWithFormat:@"Forget %@…",name],command,@{@"drive":d,@"action":@"forget"});
    }
    [menu insertItem:NSMenuItem.separatorItem atIndex:at++];
    if (@available(macOS 13.0, *)) {
        NSMenuItem *login = add(@"Open at Login", @selector(toggleLogin:), nil);
        login.state = SMAppService.mainAppService.status == SMAppServiceStatusEnabled ? NSControlStateValueOn : NSControlStateValueOff;
    }
    [menu insertItem:NSMenuItem.separatorItem atIndex:at++];
}
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    self.receivedLink = YES;
    [self.welcome.window orderOut:nil];
    self.welcome = nil;
    if (urls.count != 1) return;
    if (self.loggingOut) return;
    if (![self.gate beginLink]) {
        notice(@"OpenDrive is updating", @"Click Open in Finder again after OpenDrive restarts.");
        return;
    }
    openLink((char *)urls.firstObject.absoluteString.UTF8String);
}
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    if (!self.gate.activeLinks) return NSTerminateNow;
    NSAppleEventDescriptor *event = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
    OSType reason = [event attributeDescriptorForKeyword:kAEQuitReason].enumCodeValue;
    if (!reason) reason = [event paramDescriptorForKeyword:kAEQuitReason].enumCodeValue;
    if (reason != kAEShutDown && reason != kAERestart && reason != kAEReallyLogOut && reason != kAELogOut) {
        return NSTerminateCancel;
    }
    // Let the filesystem finish pending writes. Never force an eject.
    if (self.loggingOut) return NSTerminateLater;
    self.loggingOut = YES;
    char *raw = driveMenu();
    NSDictionary *list = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:raw length:strlen(raw)] options:0 error:nil];
    free(raw);
    for (NSDictionary *d in list[@"Drives"]) {
        if ([d[@"Mounted"] boolValue] && [self.gate beginLink]) driveAction((char *)[d[@"ID"] UTF8String],"eject");
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 12*NSEC_PER_SEC),dispatch_get_main_queue(),^{
        if (!self.loggingOut) return;
        self.loggingOut = NO;
        [NSApp replyToApplicationShouldTerminate:NO];
    });
    return NSTerminateLater;
}
- (void)dismissWelcome:(id)sender {
    [self.welcome.window orderOut:nil];
    self.welcome = nil;
}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
#ifdef OPENDRIVE_SPARKLE
    self.updates = [[ODUpdates alloc] init];
    self.updates.addDrives = ^(NSMenu *menu) {
        [(DriveDelegate *)NSApp.delegate addDriveItems:menu];
    };
    [self.updates startWithGate:self.gate];
#endif
    restoreDrives();
    NSUserDefaults *prefs = NSUserDefaults.standardUserDefaults;
    BOOL alreadyLaunched = [prefs boolForKey:@"OpenDriveHasLaunched"];
    [prefs setBool:YES forKey:@"OpenDriveHasLaunched"];
    if (self.receivedLink || alreadyLaunched) return;
    // A modal welcome would block incoming links until the user clicks OK.
    self.welcome = [[NSAlert alloc] init];
    self.welcome.messageText = @"OpenDrive is ready";
    self.welcome.informativeText = @"Choose Mount drive in the web app. Turn on Reconnect at login to keep your drive in Finder after a restart. Use the drive icon in the menu bar to open or eject a drive.";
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
