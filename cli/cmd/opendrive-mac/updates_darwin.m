//go:build darwin && cgo

#import "updates_darwin.h"

@interface ODInstallGate ()
@property(nonatomic, copy) dispatch_block_t install;
@end

@implementation ODInstallGate
- (BOOL)beginLink {
    if (self.restarting) return NO;
    _activeLinks++;
    return YES;
}
- (BOOL)pending {
    return self.install != nil;
}
- (void)resumeIfIdle {
    if (self.activeLinks || self.restarting || !self.pending) return;
    self.restarting = YES;
    self.install();
    self.install = nil;
}
- (void)finishLink {
    NSAssert(_activeLinks > 0, @"Unbalanced OpenDrive link completion");
    _activeLinks--;
    [self resumeIfIdle];
}
- (void)installWhenIdle:(dispatch_block_t)handler {
    self.install = handler;
    // Return control to Sparkle first. A mount can arrive before this runs.
    dispatch_async(dispatch_get_main_queue(), ^{ [self resumeIfIdle]; });
}
@end

#ifdef OPENDRIVE_SPARKLE
@interface ODUpdates ()
@property(nonatomic, strong) SPUStandardUpdaterController *controller;
@property(nonatomic, strong) ODInstallGate *gate;
@property(nonatomic, strong) NSStatusItem *status;
@property(nonatomic, strong) NSMenuItem *check;
@property(nonatomic, strong) NSMenuItem *automatic;
@property(nonatomic, strong) NSMenuItem *quit;
@property(nonatomic) BOOL available;
@end

@implementation ODUpdates
- (NSMenuItem *)item:(NSString *)title action:(SEL)action {
    NSMenuItem *item = [self.status.menu addItemWithTitle:title action:action keyEquivalent:@""];
    item.target = self;
    return item;
}
- (void)startWithGate:(ODInstallGate *)gate {
    self.gate = gate;
    self.status = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    self.status.button.image = [NSImage imageWithSystemSymbolName:@"externaldrive" accessibilityDescription:@"OpenDrive"];
    self.status.button.toolTip = @"OpenDrive";
    self.status.menu = [[NSMenu alloc] init];
    self.status.menu.autoenablesItems = NO;
    self.status.menu.delegate = self;
    NSString *version = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"];
    [self item:[@"OpenDrive " stringByAppendingString:version] action:NULL].enabled = NO;
    self.check = [self item:@"Check for Updates…" action:@selector(checkNow:)];
    self.automatic = [self item:@"Automatic Updates" action:@selector(toggleAutomatic:)];
    [self.status.menu addItem:NSMenuItem.separatorItem];
    self.quit = [self item:@"Quit OpenDrive" action:@selector(quitApp:)];
    self.controller = [[SPUStandardUpdaterController alloc] initWithStartingUpdater:NO
        updaterDelegate:self userDriverDelegate:self];
    [self.controller startUpdater];
}
- (void)menuNeedsUpdate:(NSMenu *)menu {
    if (!self.addDrives) return;
    while ([menu indexOfItem:self.check] > 1) [menu removeItemAtIndex:1];
    self.addDrives(menu);
}
- (void)menuWillOpen:(NSMenu *)menu {
    SPUUpdater *updater = self.controller.updater;
    self.check.enabled = updater.canCheckForUpdates && !self.gate.pending && !self.gate.restarting;
    if (self.gate.restarting) self.check.title = @"Installing Update…";
    else if (self.gate.pending) self.check.title = @"Update Ready — Eject Drives to Install";
    else self.check.title = self.available ? @"Update Available…" : @"Check for Updates…";
    self.automatic.state = updater.automaticallyChecksForUpdates && updater.automaticallyDownloadsUpdates
        ? NSControlStateValueOn : NSControlStateValueOff;
    self.automatic.enabled = !self.gate.pending && !self.gate.restarting;
    self.quit.enabled = !self.gate.activeLinks && !self.gate.restarting;
    self.quit.title = self.gate.activeLinks ? @"Eject Drives Before Quitting" : @"Quit OpenDrive";
}
- (void)toggleAutomatic:(id)sender {
    SPUUpdater *updater = self.controller.updater;
    BOOL enabled = self.automatic.state != NSControlStateValueOn;
    updater.automaticallyChecksForUpdates = enabled;
    updater.automaticallyDownloadsUpdates = enabled;
}
- (void)checkNow:(id)sender {
    [NSApp activateIgnoringOtherApps:YES];
    [self.controller checkForUpdates:sender];
}
- (void)quitApp:(id)sender {
    if (!self.gate.activeLinks) [NSApp terminate:sender];
}
- (BOOL)supportsGentleScheduledUpdateReminders { return YES; }
- (void)standardUserDriverWillHandleShowingUpdate:(BOOL)show forUpdate:(SUAppcastItem *)item state:(SPUUserUpdateState *)state {
    self.available = YES;
    self.status.button.image = [NSImage imageWithSystemSymbolName:@"arrow.down.circle" accessibilityDescription:@"OpenDrive update available"];
}
- (void)standardUserDriverWillFinishUpdateSession {
    self.available = NO;
    self.status.button.image = [NSImage imageWithSystemSymbolName:@"externaldrive" accessibilityDescription:@"OpenDrive"];
}
- (BOOL)updater:(SPUUpdater *)updater willInstallUpdateOnQuit:(SUAppcastItem *)item immediateInstallationBlock:(dispatch_block_t)install {
    [self.gate installWhenIdle:install];
    return YES;
}
- (BOOL)updater:(SPUUpdater *)updater shouldPostponeRelaunchForUpdate:(SUAppcastItem *)item untilInvokingBlock:(dispatch_block_t)install {
    if (!self.gate.activeLinks) return NO;
    [self.gate installWhenIdle:install];
    return YES;
}
- (void)updaterWillRelaunchApplication:(SPUUpdater *)updater {
    self.gate.restarting = YES;
}
- (void)updater:(SPUUpdater *)updater didAbortWithError:(NSError *)error {
    self.gate.restarting = NO;
    self.gate.install = nil;
}
@end
#endif
