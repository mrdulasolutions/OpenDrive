#import "updates_darwin.h"
#include <assert.h>

// Invoke the actual Sparkle delegates without starting a network session.
@interface ODUpdates (Test)
- (void)setGate:(ODInstallGate *)gate;
@end

int main(void) {
    @autoreleasepool {
        ODInstallGate *gate = [ODInstallGate new];
        ODUpdates *driver = [ODUpdates new];
        [driver setGate:gate];
        __block int installs = 0;
        dispatch_block_t install = ^{ installs++; };
        assert([driver updater:nil willInstallUpdateOnQuit:nil immediateInstallationBlock:install]);
        [driver updater:nil didAbortWithError:nil];
        assert(!gate.pending && !gate.restarting);
        assert([gate beginLink] && [gate beginLink]);
        assert([driver updater:nil willInstallUpdateOnQuit:nil immediateInstallationBlock:install]);
        assert(gate.pending && installs == 0);
        [gate finishLink];
        assert(installs == 0);
        [gate finishLink];
        assert(installs == 1 && !gate.pending && gate.restarting && ![gate beginLink]);
        [driver updater:nil didAbortWithError:nil];
        assert([gate beginLink]);
        assert([driver updater:nil shouldPostponeRelaunchForUpdate:nil untilInvokingBlock:install]);
        assert(installs == 1);
        [gate finishLink];
        assert(installs == 2);
        gate.restarting = NO;
        assert(![driver updater:nil shouldPostponeRelaunchForUpdate:nil untilInvokingBlock:install]);
        // A new link arrives after Sparkle schedules an idle install but before
        // the next main queue turn. It must finish before the installer runs.
        assert([driver updater:nil willInstallUpdateOnQuit:nil immediateInstallationBlock:install]);
        assert([gate beginLink]);
        dispatch_async(dispatch_get_main_queue(), ^{
            assert(installs == 2);
            [gate finishLink];
            assert(installs == 3);
            gate.restarting = NO;
            assert([driver updater:nil willInstallUpdateOnQuit:nil immediateInstallationBlock:install]);
            dispatch_async(dispatch_get_main_queue(), ^{
                assert(installs == 4 && gate.restarting);
                puts("Updater passed idle, in-flight, multi-drive, manual and recovery checks");
                exit(0);
            });
        });
        dispatch_main();
    }
}
